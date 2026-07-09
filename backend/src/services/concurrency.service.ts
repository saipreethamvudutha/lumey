/**
 * Concurrency & provider-pressure snapshot — the operator's answer to "who is
 * running, who is waiting, and what is saturated, right now".
 *
 * The observability summary (observability.service) answers "how has the fleet
 * performed over a window"; THIS answers the live-contention questions the
 * multi-project/multi-provider model raises:
 *
 *   - how many runs are ACTIVE vs QUEUED per project?
 *   - is a project blocked by its own cap, the org cap, or just waiting?
 *   - which provider is saturated / has an open circuit?
 *
 * Per-project rows are computed from the durable run rows (correct across
 * restarts); provider pressure comes from the in-process governor (live, this
 * replica). Both respect the same visibility scoping as the Fleet.
 */
import prisma from '../config/database';
import { RunStatus } from '@prisma/client';
import { runScope, type FleetViewer } from './fleet.service';
import { providerGovernor, type ProviderPressure } from '../modules/agent-runtime/runtime/model/providerGovernor';

export interface ProjectConcurrency {
  projectId: string;
  projectName: string;
  /** RUNNING, plus QUEUED runs already leased by a worker (mid-setup). */
  active: number;
  /** QUEUED with no live lease — waiting for a slot. */
  queued: number;
  /** Per-project cap, or null when uncapped. */
  maxConcurrentRuns: number | null;
  /** True when active has reached the project cap (its queue is fenced by IT). */
  atProjectCap: boolean;
}

export interface ConcurrencySnapshot {
  org: {
    /** Live runs across the org (RUNNING + leased QUEUED). */
    active: number;
    /** Waiting runs across the org. */
    queued: number;
    maxConcurrentRuns: number | null;
    atOrgCap: boolean;
  };
  projects: ProjectConcurrency[];
  /** Live provider capacity/breaker state (this replica). Empty until traffic flows. */
  providers: ProviderPressure[];
}

const EMPTY: ConcurrencySnapshot = {
  org: { active: 0, queued: 0, maxConcurrentRuns: null, atOrgCap: false },
  projects: [],
  providers: [],
};

/**
 * Live concurrency picture for what the viewer may see. Returns an empty
 * snapshot for a viewer who can't see the fleet at all (same posture as the
 * fleet/observability surfaces).
 */
export async function getConcurrencySnapshot(viewer: FleetViewer, now: Date = new Date()): Promise<ConcurrencySnapshot> {
  const where = await runScope(viewer);
  if (!where) return { ...EMPTY, providers: providerGovernor.snapshot() };

  // Running + queued totals per project, and the leased-queued subset (which
  // counts as active, mirroring the claim query's "live" definition).
  const [byProjectStatus, leasedQueued, projects] = await Promise.all([
    prisma.agentRun.groupBy({
      by: ['projectId', 'status'],
      where: { ...where, status: { in: [RunStatus.RUNNING, RunStatus.QUEUED] } },
      _count: { _all: true },
    }),
    prisma.agentRun.groupBy({
      by: ['projectId'],
      where: { ...where, status: RunStatus.QUEUED, leaseExpiresAt: { gte: now } },
      _count: { _all: true },
    }),
    prisma.project.findMany({
      where: viewer.organizationId ? { organizationId: viewer.organizationId } : {},
      select: { id: true, name: true, maxConcurrentRuns: true },
    }),
  ]);

  const leasedByProject = new Map<string, number>();
  for (const r of leasedQueued) if (r.projectId) leasedByProject.set(r.projectId, r._count._all);

  const runningByProject = new Map<string, number>();
  const queuedByProject = new Map<string, number>();
  for (const r of byProjectStatus) {
    if (!r.projectId) continue;
    if (r.status === RunStatus.RUNNING) runningByProject.set(r.projectId, r._count._all);
    else queuedByProject.set(r.projectId, r._count._all);
  }

  const projectRows: ProjectConcurrency[] = [];
  let orgActive = 0;
  let orgQueued = 0;
  for (const p of projects) {
    const running = runningByProject.get(p.id) ?? 0;
    const leased = leasedByProject.get(p.id) ?? 0;
    const totalQueued = queuedByProject.get(p.id) ?? 0;
    const active = running + leased;
    const queued = Math.max(0, totalQueued - leased);
    if (active === 0 && queued === 0) continue; // only surface projects with live/pending work
    orgActive += active;
    orgQueued += queued;
    projectRows.push({
      projectId: p.id,
      projectName: p.name,
      active,
      queued,
      maxConcurrentRuns: p.maxConcurrentRuns,
      atProjectCap: p.maxConcurrentRuns != null && active >= p.maxConcurrentRuns,
    });
  }
  projectRows.sort((a, b) => b.active - a.active || b.queued - a.queued);

  // Org cap: read the org row for the viewer's org (single-tenant fallback: the
  // org of the first surfaced run, else null cap).
  let orgCap: number | null = null;
  if (viewer.organizationId) {
    const org = await prisma.organization.findUnique({ where: { id: viewer.organizationId }, select: { maxConcurrentRuns: true } });
    orgCap = org?.maxConcurrentRuns ?? null;
  }

  return {
    org: { active: orgActive, queued: orgQueued, maxConcurrentRuns: orgCap, atOrgCap: orgCap != null && orgActive >= orgCap },
    projects: projectRows,
    providers: providerGovernor.snapshot(),
  };
}

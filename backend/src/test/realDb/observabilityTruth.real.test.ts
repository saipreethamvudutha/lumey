/**
 * Observability truthfulness — the concurrency snapshot must AGREE with what the
 * scheduler actually does. It's not enough for the numbers to be internally
 * consistent; an operator reading "Project A is at its cap" must be seeing the
 * same reason the claim query is fencing Project A's queued runs.
 *
 * These tests drive BOTH the snapshot (concurrency.service) and the real
 * claimNextRun (runQueue.service) against one Postgres state and assert they
 * tell the same story:
 *
 *   - a project the snapshot reports `atProjectCap` is a project claimNextRun
 *     refuses to advance;
 *   - snapshot `active` per project equals the scheduler's "live" count (RUNNING
 *     + leased-QUEUED) — the exact quantity the fairness query fences on;
 *   - a project NOT at cap still gets claimed, so the fence is specific.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { RunStatus } from '@prisma/client';
import { getTestPrisma, prepareSchema, resetDb, disconnectTestPrisma, ensureTestOrg } from './harness';
import { getConcurrencySnapshot } from '../../services/concurrency.service';
import { claimNextRun } from '../../modules/agent-runtime/runQueue.service';

const prisma = getTestPrisma();

beforeAll(async () => { await prepareSchema(); });
beforeEach(async () => { await resetDb(); });
afterAll(async () => { await disconnectTestPrisma(); });

let seq = 0;

async function boot() {
  const orgId = await ensureTestOrg();
  const agent = await prisma.user.create({
    data: { email: `truth-${seq++}@lumey.in`, name: 'A', passwordHash: 'x', role: 'ENGINEER', organizationId: orgId },
  });
  return { orgId, agentId: agent.id };
}

async function project(orgId: string, name: string, cap: number | null, agentId: string) {
  const p = await prisma.project.create({
    data: { organizationId: orgId, name, slug: `${name}-${seq++}`, category: 'PLATFORM', phase: 'DEVELOPMENT', maxConcurrentRuns: cap },
  });
  await prisma.projectMember.create({ data: { userId: agentId, projectId: p.id, role: 'ENGINEER' } });
  return p.id;
}

async function enqueue(orgId: string, projectId: string, agentId: string, status: RunStatus, lease: Date | null = null) {
  const task = await prisma.task.create({ data: { title: 'T', projectId, status: 'TODO', priority: 'P2', creatorId: agentId, taskNumber: ++seq } });
  return prisma.agentRun.create({ data: { taskId: task.id, agentId, organizationId: orgId, projectId, status, leaseExpiresAt: lease } });
}

describe('observability truthfulness — snapshot agrees with the scheduler', () => {
  it('a project the snapshot reports atProjectCap is exactly the project claimNextRun fences', async () => {
    const { orgId, agentId } = await boot();
    const future = new Date(Date.now() + 60_000);
    // Alpha capped at 2, already at it (2 RUNNING) + 3 waiting.
    const alpha = await project(orgId, 'Alpha', 2, agentId);
    await enqueue(orgId, alpha, agentId, RunStatus.RUNNING, future);
    await enqueue(orgId, alpha, agentId, RunStatus.RUNNING, future);
    for (let i = 0; i < 3; i++) await enqueue(orgId, alpha, agentId, RunStatus.QUEUED);
    // Beta uncapped with 1 waiting.
    const beta = await project(orgId, 'Beta', null, agentId);
    await enqueue(orgId, beta, agentId, RunStatus.QUEUED);

    const viewer = { id: agentId, role: 'ENGINEER' as const, canViewAgents: true, organizationId: orgId };
    const snap = await getConcurrencySnapshot(viewer);
    const alphaRow = snap.projects.find((p) => p.projectName === 'Alpha')!;
    const betaRow = snap.projects.find((p) => p.projectName === 'Beta')!;

    // The snapshot's claim: Alpha fenced at cap, Beta free.
    expect(alphaRow.atProjectCap).toBe(true);
    expect(betaRow.atProjectCap).toBe(false);

    // The scheduler's reality must match: the only claimable run is Beta's.
    const first = await claimNextRun('w1', { leaseMs: 60_000 });
    expect(first).not.toBeNull();
    const firstProject = await prisma.agentRun.findUnique({ where: { id: first!.runId }, select: { projectId: true } });
    expect(firstProject!.projectId).toBe(beta); // NOT alpha — the fence the snapshot advertised is real

    // Beta drained; Alpha still fenced → nothing else is claimable this instant.
    const second = await claimNextRun('w2', { leaseMs: 60_000 });
    expect(second).toBeNull();
  });

  it('snapshot.active per project equals the scheduler\'s live count (RUNNING + leased-QUEUED)', async () => {
    const { orgId, agentId } = await boot();
    const now = new Date();
    const future = new Date(now.getTime() + 60_000);
    const past = new Date(now.getTime() - 60_000);
    const p = await project(orgId, 'Gamma', null, agentId);
    // 1 RUNNING (live) + 1 QUEUED-leased (live) + 1 QUEUED-expired (NOT live) + 1 QUEUED-unleased (NOT live)
    await enqueue(orgId, p, agentId, RunStatus.RUNNING, future);
    await enqueue(orgId, p, agentId, RunStatus.QUEUED, future);
    await enqueue(orgId, p, agentId, RunStatus.QUEUED, past);
    await enqueue(orgId, p, agentId, RunStatus.QUEUED, null);

    const viewer = { id: agentId, role: 'ENGINEER' as const, canViewAgents: true, organizationId: orgId };
    const snap = await getConcurrencySnapshot(viewer, now);
    const gamma = snap.projects.find((pr) => pr.projectName === 'Gamma')!;

    // Independently compute "live" the way the claim query defines it.
    const live = await prisma.agentRun.count({
      where: {
        projectId: p,
        OR: [
          { status: RunStatus.RUNNING },
          { status: RunStatus.QUEUED, leaseExpiresAt: { gte: now } },
        ],
      },
    });
    expect(gamma.active).toBe(live); // 2
    expect(gamma.active).toBe(2);
    // The remaining two (expired + unleased) are the waiting set.
    expect(gamma.queued).toBe(2);
  });
});

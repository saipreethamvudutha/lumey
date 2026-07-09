/**
 * Real-Postgres test for the concurrency snapshot service — the operator's
 * live view of per-project active/queued runs and cap state.
 *
 * It's exercised against a real DB because the numbers come from a `groupBy`
 * plus a lease-window filter (QUEUED-but-leased counts as active), which a mock
 * can't validate. This pins the arithmetic that the ops UI/API depends on.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { RunStatus } from '@prisma/client';
import { getTestPrisma, prepareSchema, resetDb, disconnectTestPrisma, ensureTestOrg } from './harness';
import { getConcurrencySnapshot } from '../../services/concurrency.service';

const prisma = getTestPrisma();

beforeAll(async () => { await prepareSchema(); });
beforeEach(async () => { await resetDb(); });
afterAll(async () => { await disconnectTestPrisma(); });

let seq = 0;

async function scenario() {
  const orgId = await ensureTestOrg();
  await prisma.organization.update({ where: { id: orgId }, data: { maxConcurrentRuns: 5 } });
  const agent = await prisma.user.create({
    data: { email: `snap-${seq++}@lumey.in`, name: 'A', passwordHash: 'x', role: 'ENGINEER', organizationId: orgId },
  });
  const projA = await prisma.project.create({
    data: { organizationId: orgId, name: 'Alpha', slug: `alpha-${seq++}`, category: 'PLATFORM', phase: 'DEVELOPMENT', maxConcurrentRuns: 2 },
  });
  const projB = await prisma.project.create({
    data: { organizationId: orgId, name: 'Beta', slug: `beta-${seq++}`, category: 'PLATFORM', phase: 'DEVELOPMENT' },
  });

  const now = new Date();
  const future = new Date(now.getTime() + 60_000);
  const past = new Date(now.getTime() - 60_000);
  async function run(projectId: string, status: RunStatus, lease: Date | null) {
    const task = await prisma.task.create({ data: { title: 'T', projectId, status: 'TODO', priority: 'P2', creatorId: agent.id, taskNumber: ++seq } });
    return prisma.agentRun.create({ data: { taskId: task.id, agentId: agent.id, organizationId: orgId, projectId, status, leaseExpiresAt: lease } });
  }

  // Alpha: 2 RUNNING (at its cap of 2) + 3 QUEUED waiting.
  await run(projA.id, RunStatus.RUNNING, future);
  await run(projA.id, RunStatus.RUNNING, future);
  for (let i = 0; i < 3; i++) await run(projA.id, RunStatus.QUEUED, null);
  // Beta: 1 RUNNING + 1 QUEUED-but-leased (counts active) + 1 QUEUED-expired (waiting).
  await run(projB.id, RunStatus.RUNNING, future);
  await run(projB.id, RunStatus.QUEUED, future); // leased → active
  await run(projB.id, RunStatus.QUEUED, past);   // expired lease → queued

  // The real-DB harness truncates the RBAC tables, so `project.view_all`
  // resolves false here; scope the viewer through project membership instead
  // (the same path a normal member takes).
  await prisma.projectMember.createMany({
    data: [
      { userId: agent.id, projectId: projA.id, role: 'ENGINEER' },
      { userId: agent.id, projectId: projB.id, role: 'ENGINEER' },
    ],
  });

  return { orgId, adminViewer: { id: agent.id, role: 'ENGINEER' as const, canViewAgents: true, organizationId: orgId } };
}

describe('getConcurrencySnapshot', () => {
  it('reports per-project active/queued and cap state, and org rollup', async () => {
    const { adminViewer } = await scenario();
    const snap = await getConcurrencySnapshot(adminViewer);

    const alpha = snap.projects.find((p) => p.projectName === 'Alpha')!;
    const beta = snap.projects.find((p) => p.projectName === 'Beta')!;

    // Alpha: 2 active (both RUNNING), 3 queued, and it's at its per-project cap.
    expect(alpha.active).toBe(2);
    expect(alpha.queued).toBe(3);
    expect(alpha.maxConcurrentRuns).toBe(2);
    expect(alpha.atProjectCap).toBe(true);

    // Beta: RUNNING + leased-QUEUED = 2 active; expired-lease QUEUED = 1 queued.
    expect(beta.active).toBe(2);
    expect(beta.queued).toBe(1);
    expect(beta.atProjectCap).toBe(false); // uncapped

    // Org rollup: 4 active (2+2), 4 queued (3+1), cap 5, not yet at cap.
    expect(snap.org.active).toBe(4);
    expect(snap.org.queued).toBe(4);
    expect(snap.org.maxConcurrentRuns).toBe(5);
    expect(snap.org.atOrgCap).toBe(false);
  });

  it('returns an empty project list for a viewer who cannot see the fleet', async () => {
    const { orgId } = await scenario();
    const outsider = { id: 'nobody', role: 'CLIENT' as const, canViewAgents: false, organizationId: orgId };
    const snap = await getConcurrencySnapshot(outsider);
    expect(snap.projects).toEqual([]);
  });
});

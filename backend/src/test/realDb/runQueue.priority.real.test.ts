/**
 * Priority × fairness interaction in the claim query — pinning how run priority
 * and project fair-share compose, because the two can pull in opposite
 * directions and operators need to know which wins.
 *
 * The claim orders by: `COALESCE(live_by_project, 0) ASC, priority DESC,
 * createdAt ASC`. So:
 *   - FAIRNESS DOMINATES: a run in a less-loaded project is claimed before a
 *     higher-priority run in a more-loaded project (anti-starvation is the
 *     stronger guarantee — a flood of P9 work in one project can't monopolize
 *     the pool over another project's P0 work... and vice-versa).
 *   - PRIORITY BREAKS TIES: among projects at the SAME live-load, higher
 *     priority is claimed first, then FIFO.
 *
 * These tests lock that contract in so a future change to the ORDER BY can't
 * silently flip it. (See docs/modules/CONCURRENCY.md.)
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { RunStatus } from '@prisma/client';
import { getTestPrisma, prepareSchema, resetDb, disconnectTestPrisma, ensureTestOrg } from './harness';
import { claimNextRun } from '../../modules/agent-runtime/runQueue.service';

const prisma = getTestPrisma();

beforeAll(async () => { await prepareSchema(); });
beforeEach(async () => { await resetDb(); });
afterAll(async () => { await disconnectTestPrisma(); });

let seq = 0;

async function boot() {
  const orgId = await ensureTestOrg();
  const agent = await prisma.user.create({
    data: { email: `prio-${seq++}@lumey.in`, name: 'A', passwordHash: 'x', role: 'ENGINEER', organizationId: orgId },
  });
  return { orgId, agentId: agent.id };
}

async function project(orgId: string) {
  const p = await prisma.project.create({
    data: { organizationId: orgId, name: `P${seq}`, slug: `p-${seq++}`, category: 'PLATFORM', phase: 'DEVELOPMENT' },
  });
  return p.id;
}

async function enqueue(orgId: string, projectId: string, agentId: string, priority: number, status: RunStatus = RunStatus.QUEUED, lease: Date | null = null) {
  const task = await prisma.task.create({ data: { title: 'T', projectId, status: 'TODO', priority: 'P2', creatorId: agentId, taskNumber: ++seq } });
  return prisma.agentRun.create({ data: { taskId: task.id, agentId, organizationId: orgId, projectId, status, priority, leaseExpiresAt: lease } });
}

async function projectOf(runId: string): Promise<string | null> {
  return (await prisma.agentRun.findUnique({ where: { id: runId }, select: { projectId: true } }))!.projectId;
}

describe('claim priority × fairness', () => {
  it('within one project (equal load), higher run priority is claimed first, then FIFO', async () => {
    const { orgId, agentId } = await boot();
    const p = await project(orgId);
    const low = await enqueue(orgId, p, agentId, 0);
    const high = await enqueue(orgId, p, agentId, 9);
    const mid = await enqueue(orgId, p, agentId, 5);

    const first = await claimNextRun('w1', { leaseMs: 60_000 });
    const second = await claimNextRun('w2', { leaseMs: 60_000 });
    const third = await claimNextRun('w3', { leaseMs: 60_000 });
    expect(first!.runId).toBe(high.id); // priority 9 first
    expect(second!.runId).toBe(mid.id); // then 5
    expect(third!.runId).toBe(low.id);  // then 0
  });

  it('fairness dominates priority: a less-loaded project wins even with lower priority', async () => {
    const { orgId, agentId } = await boot();
    const busy = await project(orgId);
    const idle = await project(orgId);

    // "busy" already has a live run (load 1) and a high-priority P9 queued.
    await enqueue(orgId, busy, agentId, 0, RunStatus.RUNNING, new Date(Date.now() + 60_000));
    await enqueue(orgId, busy, agentId, 9);
    // "idle" has load 0 and only a low-priority P0 queued.
    const idleRun = await enqueue(orgId, idle, agentId, 0);

    // Least-loaded-first → idle's P0 is claimed before busy's P9.
    const first = await claimNextRun('w1', { leaseMs: 60_000 });
    expect(await projectOf(first!.runId)).toBe(idle);
    expect(first!.runId).toBe(idleRun.id);
  });

  it('at equal project load across projects, priority decides which project advances', async () => {
    const { orgId, agentId } = await boot();
    const a = await project(orgId);
    const b = await project(orgId);
    // Both projects load 0. A has a P1 run, B has a P7 run.
    await enqueue(orgId, a, agentId, 1);
    const bHigh = await enqueue(orgId, b, agentId, 7);

    const first = await claimNextRun('w1', { leaseMs: 60_000 });
    expect(first!.runId).toBe(bHigh.id); // equal load → higher priority wins the tie
  });
});

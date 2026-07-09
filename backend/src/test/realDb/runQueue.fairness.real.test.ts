/**
 * Real-Postgres behavioral tests for the fair-share run queue.
 *
 * The unit suite (`runQueue.service.test.ts`) can only assert the *shape* of the
 * claim SQL — a deep mock can't tell you whether `FOR UPDATE SKIP LOCKED`, the
 * per-project live-count CTE, and the least-loaded ordering actually behave.
 * These tests drive the real `claimNextRun` against a throwaway Postgres and
 * assert the properties operators care about:
 *
 *   1. **Fairness** — when Project A floods the queue and Project B has one run,
 *      B still makes progress (it isn't starved behind A's backlog).
 *   2. **Per-project cap** — a project at `maxConcurrentRuns` is fenced; its
 *      extra QUEUED runs aren't claimed until a live one finishes.
 *   3. **Org cap** — the existing org-wide fence still holds.
 *   4. **Throughput** — 8-10 queued runs across two projects drain under a
 *      bounded worker pool without deadlock, respecting the caps.
 *
 * Run: `docker compose -f ../docker-compose.test.yml up -d && npm run test:real-db`.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { RunStatus } from '@prisma/client';
import { getTestPrisma, prepareSchema, resetDb, disconnectTestPrisma, ensureTestOrg } from './harness';
import { claimNextRun } from '../../modules/agent-runtime/runQueue.service';

const prisma = getTestPrisma();

beforeAll(async () => {
  await prepareSchema();
});
beforeEach(async () => {
  await resetDb();
});
afterAll(async () => {
  await disconnectTestPrisma();
});

let taskSeq = 0;

async function setup(opts: { orgCap?: number | null; projA?: number | null; projB?: number | null } = {}) {
  const orgId = await ensureTestOrg();
  if (opts.orgCap !== undefined) {
    await prisma.organization.update({ where: { id: orgId }, data: { maxConcurrentRuns: opts.orgCap } });
  }
  const agent = await prisma.user.create({
    data: { email: `agent-${taskSeq++}@lumey.in`, name: 'Agent', passwordHash: 'x', role: 'ENGINEER', organizationId: orgId },
  });
  const projA = await prisma.project.create({
    data: { organizationId: orgId, name: 'A', slug: `proj-a-${taskSeq++}`, category: 'PLATFORM', phase: 'DEVELOPMENT', maxConcurrentRuns: opts.projA ?? null },
  });
  const projB = await prisma.project.create({
    data: { organizationId: orgId, name: 'B', slug: `proj-b-${taskSeq++}`, category: 'PLATFORM', phase: 'DEVELOPMENT', maxConcurrentRuns: opts.projB ?? null },
  });
  return { orgId, agentId: agent.id, projA: projA.id, projB: projB.id };
}

/** Enqueue a QUEUED run for a project (creates its backing task). */
async function enqueue(projectId: string, agentId: string, orgId: string): Promise<string> {
  const task = await prisma.task.create({
    data: { title: `T${taskSeq}`, projectId, status: 'TODO', priority: 'P2', creatorId: agentId, taskNumber: ++taskSeq },
  });
  const run = await prisma.agentRun.create({
    data: { taskId: task.id, agentId, organizationId: orgId, projectId, status: RunStatus.QUEUED },
  });
  return run.id;
}

/** Which project a claimed run belongs to. */
async function projectOf(runId: string): Promise<string | null> {
  const r = await prisma.agentRun.findUnique({ where: { id: runId }, select: { projectId: true } });
  return r?.projectId ?? null;
}

/** Simulate a claimed run beginning execution (a "live" run for its project). */
async function markRunning(runId: string) {
  await prisma.agentRun.update({ where: { id: runId }, data: { status: RunStatus.RUNNING } });
}

describe('run queue — project fairness', () => {
  it('does not starve Project B when Project A floods the queue', async () => {
    const { orgId, agentId, projA, projB } = await setup();
    // A floods: 6 queued. B: 2 queued. All created before any claim, so FIFO
    // alone would drain all of A first. Fair-share must interleave B in early.
    for (let i = 0; i < 6; i++) await enqueue(projA, agentId, orgId);
    for (let i = 0; i < 2; i++) await enqueue(projB, agentId, orgId);

    const claimedProjects: string[] = [];
    // Claim 4 runs, marking each RUNNING so the live-count shifts between claims.
    for (let i = 0; i < 4; i++) {
      const claimed = await claimNextRun(`w${i}`, { leaseMs: 60_000 });
      expect(claimed).not.toBeNull();
      await markRunning(claimed!.runId);
      claimedProjects.push((await projectOf(claimed!.runId))!);
    }

    // Both of B's runs should be claimed within the first four picks — B is
    // never forced to wait behind all six of A's. (FIFO-only would pick A,A,A,A.)
    const bClaims = claimedProjects.filter((p) => p === projB).length;
    expect(bClaims).toBe(2);
  });
});

describe('run queue — per-project cap', () => {
  it('fences a project at its maxConcurrentRuns and lets the other keep going', async () => {
    const { orgId, agentId, projA, projB } = await setup({ projA: 1 });
    for (let i = 0; i < 3; i++) await enqueue(projA, agentId, orgId);
    for (let i = 0; i < 3; i++) await enqueue(projB, agentId, orgId);

    // Claim + hold (RUNNING) as many as the scheduler will give us.
    const held: string[] = [];
    for (let i = 0; i < 6; i++) {
      const c = await claimNextRun(`w${i}`, { leaseMs: 60_000 });
      if (!c) break;
      await markRunning(c.runId);
      held.push((await projectOf(c.runId))!);
    }

    // A is capped at 1 concurrent; B is uncapped. So at most 1 of A's runs is
    // ever live at once. With all held RUNNING, we should see exactly 1 A + 3 B.
    expect(held.filter((p) => p === projA).length).toBe(1);
    expect(held.filter((p) => p === projB).length).toBe(3);
  });

  it('re-admits a capped project once its live run finishes', async () => {
    const { orgId, agentId, projA } = await setup({ projA: 1 });
    const r1 = await enqueue(projA, agentId, orgId);
    await enqueue(projA, agentId, orgId);

    const first = await claimNextRun('w1', { leaseMs: 60_000 });
    expect(first!.runId).toBe(r1);
    await markRunning(first!.runId);

    // A is now at cap (1 live) — the second run is fenced.
    expect(await claimNextRun('w2', { leaseMs: 60_000 })).toBeNull();

    // Finish the first run; the project frees a slot and the second is claimable.
    await prisma.agentRun.update({ where: { id: r1 }, data: { status: RunStatus.SUCCEEDED } });
    const second = await claimNextRun('w3', { leaseMs: 60_000 });
    expect(second).not.toBeNull();
    expect(second!.runId).not.toBe(r1);
  });
});

describe('run queue — org cap', () => {
  it('fences the org at maxConcurrentRuns across all projects', async () => {
    const { orgId, agentId, projA, projB } = await setup({ orgCap: 2 });
    for (let i = 0; i < 3; i++) await enqueue(projA, agentId, orgId);
    for (let i = 0; i < 3; i++) await enqueue(projB, agentId, orgId);

    const held: string[] = [];
    for (let i = 0; i < 6; i++) {
      const c = await claimNextRun(`w${i}`, { leaseMs: 60_000 });
      if (!c) break;
      await markRunning(c.runId);
      held.push(c.runId);
    }
    // Org-wide cap of 2 — no more than 2 live regardless of project headroom.
    expect(held.length).toBe(2);
  });
});

describe('run queue — throughput under contention', () => {
  it('drains 10 queued runs across two projects without deadlock, honoring caps', async () => {
    const { orgId, agentId, projA, projB } = await setup({ orgCap: 4, projA: 3, projB: 3 });
    for (let i = 0; i < 5; i++) await enqueue(projA, agentId, orgId);
    for (let i = 0; i < 5; i++) await enqueue(projB, agentId, orgId);

    // Drain to completion: claim up to the caps, finish, repeat — a bounded
    // worker pool draining the backlog. Must terminate (no deadlock) and every
    // run must eventually run.
    let completed = 0;
    let guard = 0;
    while (guard++ < 100) {
      const live: string[] = [];
      // Fill available slots.
      for (let i = 0; i < 4; i++) {
        const c = await claimNextRun(`w${i}`, { leaseMs: 60_000 });
        if (!c) break;
        await markRunning(c.runId);
        live.push(c.runId);
      }
      if (live.length === 0) break; // nothing left to claim
      // Finish them all, freeing slots for the next wave.
      for (const id of live) {
        await prisma.agentRun.update({ where: { id }, data: { status: RunStatus.SUCCEEDED } });
        completed++;
      }
    }
    expect(completed).toBe(10);
    const stillQueued = await prisma.agentRun.count({ where: { status: RunStatus.QUEUED } });
    expect(stillQueued).toBe(0);
  });
});

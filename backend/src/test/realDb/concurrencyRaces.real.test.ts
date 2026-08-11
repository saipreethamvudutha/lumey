/**
 * Phase 2.5 — concurrency and race conditions, against real Postgres.
 *
 * These properties are unprovable against a mock. `FOR UPDATE SKIP LOCKED` is a
 * database behaviour; a read-then-write race is a database interleaving. A deep
 * mock returns whatever it was told to, in whatever order the test wrote it, so
 * it can only ever confirm the shape of the SQL — never that two workers hitting
 * it at the same instant get disjoint answers.
 *
 * Four claims, each one an operator's question:
 *
 *   1. N workers race for one queued run → **exactly one** wins.
 *   2. The same approval decided twice → the **second is refused**.
 *   3. A lease expires mid-run while the original worker is still alive →
 *      the stale worker cannot renew, and cannot clobber the new holder.
 *   4. Per-org concurrency caps hold under a genuine burst, not just serially.
 *
 * Run: `docker compose -f ../docker-compose.test.yml up -d && npm run test:real-db`.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { ApprovalStatus, RunStatus } from '@prisma/client';
import { getTestPrisma, prepareSchema, resetDb, disconnectTestPrisma, ensureTestOrg } from './harness';
import { claimNextRun, renewLease, releaseRun } from '../../modules/agent-runtime/runQueue.service';
import { createApproval, recordApprovalDecision } from '../../services/runApproval.service';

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

let seq = 0;

async function seedOrg(opts: { orgCap?: number | null } = {}) {
  const orgId = await ensureTestOrg();
  if (opts.orgCap !== undefined) {
    await prisma.organization.update({ where: { id: orgId }, data: { maxConcurrentRuns: opts.orgCap } });
  }
  const agent = await prisma.user.create({
    data: { email: `agent-${++seq}@race.test`, name: 'Agent', passwordHash: 'x', role: 'ENGINEER', organizationId: orgId },
  });
  const project = await prisma.project.create({
    data: { organizationId: orgId, name: 'Race', slug: `race-${++seq}`, category: 'PLATFORM', phase: 'DEVELOPMENT' },
  });
  return { orgId, agentId: agent.id, projectId: project.id };
}

async function queueRun(orgId: string, agentId: string, projectId: string) {
  const task = await prisma.task.create({
    data: { title: `race task ${++seq}`, projectId, status: 'TODO', priority: 'P2', creatorId: agentId, taskNumber: ++seq },
  });
  return prisma.agentRun.create({
    data: { taskId: task.id, agentId, organizationId: orgId, projectId, status: RunStatus.QUEUED },
  });
}

/** Fire N operations as concurrently as this process can manage. */
function race<T>(n: number, op: (i: number) => Promise<T>): Promise<PromiseSettledResult<T>[]> {
  return Promise.allSettled(Array.from({ length: n }, (_, i) => op(i)));
}

// ─── 1. Exactly one worker wins ──────────────────────────────────────────────

describe('claim race — one run, many workers', () => {
  it('hands a single queued run to exactly one worker', async () => {
    const { orgId, agentId, projectId } = await seedOrg({ orgCap: null });
    const run = await queueRun(orgId, agentId, projectId);

    const results = await race(10, (i) => claimNextRun(`w${i}`, { leaseMs: 60_000 }));
    const claims = results
      .filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof claimNextRun>>> => r.status === 'fulfilled')
      .map((r) => r.value)
      .filter((v): v is NonNullable<typeof v> => v !== null);

    // The whole point of SKIP LOCKED: the losers get null, not a duplicate and
    // not an error. Two workers executing one run means double side effects.
    expect(claims).toHaveLength(1);
    expect(claims[0].runId).toBe(run.id);
    // …and the winner is recorded, so a heartbeat can be fenced to them.
    const row = await prisma.agentRun.findUniqueOrThrow({ where: { id: run.id }, select: { claimedBy: true, leaseExpiresAt: true } });
    expect(row.claimedBy).toBeTruthy();
    expect(row.leaseExpiresAt).toBeTruthy();
  });

  it('never hands the same run to two workers when many runs are contested', async () => {
    const { orgId, agentId, projectId } = await seedOrg({ orgCap: null });
    const runs = await Promise.all(Array.from({ length: 6 }, () => queueRun(orgId, agentId, projectId)));

    const results = await race(12, (i) => claimNextRun(`w${i}`, { leaseMs: 60_000 }));
    const claimed = results
      .filter((r) => r.status === 'fulfilled')
      .map((r) => (r as PromiseFulfilledResult<{ runId: string } | null>).value)
      .filter((v): v is { runId: string } => v !== null)
      .map((v) => v.runId);

    expect(new Set(claimed).size).toBe(claimed.length); // no duplicates
    expect(claimed.length).toBeLessThanOrEqual(runs.length);
    expect(claimed.length).toBeGreaterThan(0); // the pool made progress
  });

  it('a claimed run is invisible to later workers until its lease lapses', async () => {
    const { orgId, agentId, projectId } = await seedOrg({ orgCap: null });
    await queueRun(orgId, agentId, projectId);

    expect(await claimNextRun('first', { leaseMs: 60_000 })).not.toBeNull();
    expect(await claimNextRun('second', { leaseMs: 60_000 })).toBeNull();
  });
});

// ─── 2. One approval, one decision ───────────────────────────────────────────

describe('approval race — the same gate decided twice', () => {
  async function pendingApproval() {
    const { orgId, agentId, projectId } = await seedOrg({ orgCap: null });
    const run = await queueRun(orgId, agentId, projectId);
    const approval = await createApproval({
      runId: run.id,
      taskId: (await prisma.agentRun.findUniqueOrThrow({ where: { id: run.id }, select: { taskId: true } })).taskId,
      action: 'open_pr',
      summary: 'Open a pull request',
    });
    return { approval, agentId };
  }

  it('refuses a second decision made after the first', async () => {
    const { approval, agentId } = await pendingApproval();
    await recordApprovalDecision({ approvalId: approval.id, approved: true, userId: agentId });
    await expect(recordApprovalDecision({ approvalId: approval.id, approved: false, userId: agentId })).rejects.toThrow(/already/i);
  });

  // The interleaving the sequential test cannot see: two approvers pressing at
  // the same instant. A read-then-update lets both pass the PENDING check, and
  // the loser silently overwrites the winner — an approve can be turned into a
  // reject, or worse, a reject into an approve, after the loop already acted.
  it('refuses the second decision even when both arrive simultaneously', async () => {
    const { approval, agentId } = await pendingApproval();

    const results = await race(2, (i) =>
      recordApprovalDecision({ approvalId: approval.id, approved: i === 0, userId: agentId, reason: `decider ${i}` }),
    );
    const ok = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r) => r.status === 'rejected');

    expect(ok).toHaveLength(1);
    expect(refused).toHaveLength(1);

    // And the stored decision matches the one that was accepted — not the one
    // that lost the race.
    const stored = await prisma.runApprovalRequest.findUniqueOrThrow({ where: { id: approval.id } });
    const winner = (ok[0] as PromiseFulfilledResult<{ approval: { status: ApprovalStatus; reason: string | null } }>).value;
    expect(stored.status).toBe(winner.approval.status);
    expect(stored.reason).toBe(winner.approval.reason);
  });

  it('holds under a wider burst of simultaneous deciders', async () => {
    const { approval, agentId } = await pendingApproval();
    const results = await race(8, (i) => recordApprovalDecision({ approvalId: approval.id, approved: i % 2 === 0, userId: agentId }));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const stored = await prisma.runApprovalRequest.findUniqueOrThrow({ where: { id: approval.id } });
    expect([ApprovalStatus.APPROVED, ApprovalStatus.REJECTED]).toContain(stored.status);
  });
});

// ─── 3. A lease that lapses under a live worker ──────────────────────────────

describe('lease expiry while the original worker is still alive', () => {
  it('lets a second worker reclaim, and refuses the stale worker its heartbeat', async () => {
    const { orgId, agentId, projectId } = await seedOrg({ orgCap: null });
    const run = await queueRun(orgId, agentId, projectId);

    // Worker A claims with a lease that is already expiring.
    const a = await claimNextRun('worker-a', { leaseMs: 1 });
    expect(a?.runId).toBe(run.id);
    await new Promise((r) => setTimeout(r, 25));

    // Worker B reclaims the lapsed run — this is the intended recovery path.
    const b = await claimNextRun('worker-b', { leaseMs: 60_000 });
    expect(b?.runId).toBe(run.id);

    // A is still running and does not know it was presumed dead. Its heartbeat
    // must fail, which is the signal to stop — otherwise both workers execute
    // the same run and every side effect happens twice.
    expect(await renewLease(run.id, 'worker-a', 60_000)).toBe(false);
    expect(await renewLease(run.id, 'worker-b', 60_000)).toBe(true);
  });

  it('a stale worker releasing cannot strip the new holder’s lease', async () => {
    const { orgId, agentId, projectId } = await seedOrg({ orgCap: null });
    const run = await queueRun(orgId, agentId, projectId);

    await claimNextRun('worker-a', { leaseMs: 1 });
    await new Promise((r) => setTimeout(r, 25));
    await claimNextRun('worker-b', { leaseMs: 60_000 });

    // A finishes its doomed work and tidies up. Scoped to `claimedBy`, so it is
    // a no-op — an unscoped release would hand B's live run back to the queue
    // and a third worker would start it in parallel.
    await releaseRun(run.id, 'worker-a');

    const row = await prisma.agentRun.findUniqueOrThrow({ where: { id: run.id }, select: { claimedBy: true, leaseExpiresAt: true } });
    expect(row.claimedBy).toBe('worker-b');
    expect(row.leaseExpiresAt).not.toBeNull();
  });

  it('two workers racing for the SAME lapsed run still yield one winner', async () => {
    const { orgId, agentId, projectId } = await seedOrg({ orgCap: null });
    const run = await queueRun(orgId, agentId, projectId);
    await claimNextRun('worker-a', { leaseMs: 1 });
    await new Promise((r) => setTimeout(r, 25));

    const results = await race(6, (i) => claimNextRun(`reclaimer-${i}`, { leaseMs: 60_000 }));
    const winners = results
      .filter((r) => r.status === 'fulfilled')
      .map((r) => (r as PromiseFulfilledResult<{ runId: string } | null>).value)
      .filter(Boolean);
    expect(winners).toHaveLength(1);
    expect((winners[0] as { runId: string }).runId).toBe(run.id);
  });
});

// ─── 4. Caps under a burst, not just serially ────────────────────────────────

describe('org concurrency cap under simultaneous pressure', () => {
  it('never lets a burst of workers exceed the org cap', async () => {
    const CAP = 2;
    const { orgId, agentId, projectId } = await seedOrg({ orgCap: CAP });
    await Promise.all(Array.from({ length: 8 }, () => queueRun(orgId, agentId, projectId)));

    const results = await race(8, (i) => claimNextRun(`burst-${i}`, { leaseMs: 60_000 }));
    const claimed = results
      .filter((r) => r.status === 'fulfilled')
      .map((r) => (r as PromiseFulfilledResult<{ runId: string } | null>).value)
      .filter(Boolean);

    // A cap enforced only by serial arithmetic would be exceeded here: every
    // worker reads the same live-count before any of them writes.
    expect(claimed.length).toBeLessThanOrEqual(CAP);
  });

  it('releases capacity as leases are freed, without over-issuing', async () => {
    const CAP = 1;
    const { orgId, agentId, projectId } = await seedOrg({ orgCap: CAP });
    const runs = await Promise.all(Array.from({ length: 3 }, () => queueRun(orgId, agentId, projectId)));

    const first = await claimNextRun('w1', { leaseMs: 60_000 });
    expect(first).not.toBeNull();
    expect(await claimNextRun('w2', { leaseMs: 60_000 })).toBeNull(); // fenced

    await prisma.agentRun.update({ where: { id: first!.runId }, data: { status: RunStatus.AWAITING_REVIEW } });
    await releaseRun(first!.runId, 'w1');

    const second = await claimNextRun('w3', { leaseMs: 60_000 });
    expect(second).not.toBeNull();
    expect(runs.map((r) => r.id)).toContain(second!.runId);
    expect(second!.runId).not.toBe(first!.runId);
  });
});

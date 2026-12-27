/**
 * HITL restart survival — the durability contract for parked runs, against a
 * real Postgres and the REAL `recoverInterruptedRuns` (which runs once at boot,
 * before the worker pool starts). This is the enterprise requirement: "a paused
 * or awaiting-input run must survive restart and resume correctly."
 *
 * The unit test for recovery uses a deep prisma mock, so it can't catch a bug in
 * the actual SQL/transition logic (an illegal status transition silently
 * swallowed by the recover loop's `.catch`, a pending-question query that
 * matches the wrong rows, etc.). This drives the real thing and asserts the
 * exact survive-vs-fail outcome for every parked/interrupted state:
 *
 *   SURVIVES:  PAUSED · AWAITING_INPUT w/ pending clarification · AWAITING_INPUT
 *              w/ pending approval · RUNNING under a LIVE lease (another replica)
 *              · QUEUED (expired lease cleared, left claimable)
 *   CONTINUES: RUNNING w/ expired lease and a saved transcript (back to QUEUED)
 *   FAILS:     RUNNING w/ expired lease and no transcript · AWAITING_INPUT w/ NO pending row
 *              (invisible dead-end) · QUEUED crash-looper (attempts >= MAX)
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { RunStatus } from '@prisma/client';
import { getTestPrisma, prepareSchema, resetDb, disconnectTestPrisma, ensureTestOrg } from './harness';
import { claimNextRun, recoverInterruptedRuns, renewLease, runStopReason, MAX_RUN_ATTEMPTS } from '../../modules/agent-runtime/runQueue.service';

const prisma = getTestPrisma();

beforeAll(async () => { await prepareSchema(); });
beforeEach(async () => { await resetDb(); });
afterAll(async () => { await disconnectTestPrisma(); });

let seq = 0;

async function boot() {
  const orgId = await ensureTestOrg();
  const agent = await prisma.user.create({
    data: { email: `hitl-${seq++}@lumey.in`, name: 'A', passwordHash: 'x', role: 'ENGINEER', organizationId: orgId },
  });
  const project = await prisma.project.create({
    data: { organizationId: orgId, name: 'P', slug: `p-${seq++}`, category: 'PLATFORM', phase: 'DEVELOPMENT' },
  });
  return { orgId, agentId: agent.id, projectId: project.id };
}

async function run(
  ctx: { orgId: string; agentId: string; projectId: string },
  status: RunStatus,
  opts: { lease?: Date | null; attempts?: number } = {},
) {
  const task = await prisma.task.create({
    data: { title: 'T', projectId: ctx.projectId, status: 'TODO', priority: 'P2', creatorId: ctx.agentId, taskNumber: ++seq },
  });
  return prisma.agentRun.create({
    data: {
      taskId: task.id,
      agentId: ctx.agentId,
      organizationId: ctx.orgId,
      projectId: ctx.projectId,
      status,
      leaseExpiresAt: opts.lease ?? null,
      // A lease is always taken together with a claimant (see claimNextRun) — a
      // real orphaned run has both set, so model that here.
      claimedBy: opts.lease ? 'dead-worker' : null,
      claimedAt: opts.lease ?? null,
      attempts: opts.attempts ?? 0,
    },
  });
}

async function statusOf(id: string): Promise<RunStatus> {
  return (await prisma.agentRun.findUnique({ where: { id }, select: { status: true } }))!.status;
}

describe('recoverInterruptedRuns — restart survival contract', () => {
  it('leaves PAUSED and pending-backed AWAITING_INPUT runs alone; fails the dead ends', async () => {
    const ctx = await boot();
    const now = new Date();
    const past = new Date(now.getTime() - 60_000);
    const future = new Date(now.getTime() + 60_000);

    // Survivors
    const paused = await run(ctx, RunStatus.PAUSED);
    const awaitingClar = await run(ctx, RunStatus.AWAITING_INPUT);
    await prisma.runClarificationRequest.create({ data: { runId: awaitingClar.id, question: 'which env?', status: 'PENDING' } });
    const awaitingAppr = await run(ctx, RunStatus.AWAITING_INPUT);
    await prisma.runApprovalRequest.create({ data: { runId: awaitingAppr.id, action: 'open_pr', summary: 'open the PR', status: 'PENDING' } });
    const runningLive = await run(ctx, RunStatus.RUNNING, { lease: future });
    const queuedExpired = await run(ctx, RunStatus.QUEUED, { lease: past });

    // Casualties
    const awaitingOrphan = await run(ctx, RunStatus.AWAITING_INPUT); // no pending row
    const runningDead = await run(ctx, RunStatus.RUNNING, { lease: past });
    const crashLooper = await run(ctx, RunStatus.QUEUED, { attempts: MAX_RUN_ATTEMPTS });

    const result = await recoverInterruptedRuns(now);

    // Survivors keep their parked/live state.
    expect(await statusOf(paused.id)).toBe(RunStatus.PAUSED);
    expect(await statusOf(awaitingClar.id)).toBe(RunStatus.AWAITING_INPUT);
    expect(await statusOf(awaitingAppr.id)).toBe(RunStatus.AWAITING_INPUT);
    expect(await statusOf(runningLive.id)).toBe(RunStatus.RUNNING);
    expect(await statusOf(queuedExpired.id)).toBe(RunStatus.QUEUED);
    // …and the QUEUED survivor's stale lease is cleared so a worker can re-claim it.
    const requeued = await prisma.agentRun.findUnique({ where: { id: queuedExpired.id }, select: { claimedBy: true, leaseExpiresAt: true } });
    expect(requeued!.claimedBy).toBeNull();
    expect(requeued!.leaseExpiresAt).toBeNull();

    // Dead ends fail honestly.
    expect(await statusOf(awaitingOrphan.id)).toBe(RunStatus.FAILED);
    expect(await statusOf(runningDead.id)).toBe(RunStatus.FAILED);
    expect(await statusOf(crashLooper.id)).toBe(RunStatus.FAILED);

    // The reaper reports what it did.
    expect(result.failed).toBe(3);
    expect(result.requeued).toBe(1);
  });

  it('re-queues a dead server\'s run to continue from its transcript, closing the call it died in', async () => {
    const ctx = await boot();
    const now = new Date();
    const past = new Date(now.getTime() - 60_000);
    const messages = [
      { role: 'user', content: 'Begin.' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'bash', arguments: '{}' }] },
    ];
    const interrupted = await run(ctx, RunStatus.RUNNING, { lease: past, attempts: 1 });
    const looping = await run(ctx, RunStatus.RUNNING, { lease: past, attempts: MAX_RUN_ATTEMPTS });
    for (const r of [interrupted, looping]) await prisma.runTranscript.create({ data: { runId: r.id, messages, turns: 1, revisions: 0 } });

    // Two servers may sweep at the same moment.
    await Promise.all([recoverInterruptedRuns(now), recoverInterruptedRuns(now)]);

    expect(await statusOf(interrupted.id)).toBe(RunStatus.QUEUED);
    expect(await statusOf(looping.id)).toBe(RunStatus.FAILED); // it has crashed too often
    const saved = (await prisma.runTranscript.findUnique({ where: { runId: interrupted.id } }))!.messages as { role: string; toolCallId?: string }[];
    expect(saved.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(saved[2].toolCallId).toBe('c1');
    // The old server, if it is somehow alive, can no longer renew.
    expect(await renewLease(interrupted.id, 'dead-worker', 60_000)).toBe(false);
    expect((await claimNextRun('survivor', { leaseMs: 60_000 }))?.runId).toBe(interrupted.id);
  });

  it('leaves a park in progress alone: AWAITING_INPUT is written just before its question', async () => {
    const ctx = await boot();
    const parking = await run(ctx, RunStatus.AWAITING_INPUT, { lease: new Date(Date.now() + 60_000) });
    await recoverInterruptedRuns();
    expect(await statusOf(parking.id)).toBe(RunStatus.AWAITING_INPUT);
  });

  it('runStopReason sees every way of stopping an agent', async () => {
    const ctx = await boot();
    const r = await run(ctx, RunStatus.RUNNING, { lease: new Date(Date.now() + 60_000) });
    expect(await runStopReason(r.id)).toBeNull();
    await prisma.agentPolicy.create({ data: { userId: ctx.agentId, enabled: false } });
    expect(await runStopReason(r.id)).toBe('agent-disabled');
    await prisma.agentPolicy.update({ where: { userId: ctx.agentId }, data: { enabled: true } });
    await prisma.user.update({ where: { id: ctx.agentId }, data: { isActive: false } });
    expect(await runStopReason(r.id)).toBe('agent-disabled');
    await prisma.agentRun.update({ where: { id: r.id }, data: { status: RunStatus.CANCELLED } });
    expect(await runStopReason(r.id)).toBe('ended');
  });

  it('cancels the open questions of a failed (dead-lease) RUNNING run so nothing dangles in an inbox', async () => {
    const ctx = await boot();
    const now = new Date();
    const past = new Date(now.getTime() - 60_000);

    const dead = await run(ctx, RunStatus.RUNNING, { lease: past });
    await prisma.runClarificationRequest.create({ data: { runId: dead.id, question: 'still there?', status: 'PENDING' } });
    await prisma.runApprovalRequest.create({ data: { runId: dead.id, action: 'open_pr', summary: 'x', status: 'PENDING' } });

    await recoverInterruptedRuns(now);

    expect(await statusOf(dead.id)).toBe(RunStatus.FAILED);
    // Its pending clarification + approval must be closed (not left PENDING in a human's inbox).
    const clar = await prisma.runClarificationRequest.findFirst({ where: { runId: dead.id }, select: { status: true } });
    const appr = await prisma.runApprovalRequest.findFirst({ where: { runId: dead.id }, select: { status: true } });
    expect(clar!.status).not.toBe('PENDING');
    expect(appr!.status).not.toBe('PENDING');
  });
});

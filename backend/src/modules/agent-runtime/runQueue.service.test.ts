import './../../test/prismaMock';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prismaMock } from '../../test/prismaMock';
import { RunStatus } from '@prisma/client';

// The recovery path drives the run service + question-cancel helpers; spy them so
// the test stays on the queue's own logic (which states get failed / requeued).
const { transitionSpy, cancelClarSpy, cancelApprSpy } = vi.hoisted(() => ({
  transitionSpy: vi.fn().mockResolvedValue({}),
  cancelClarSpy: vi.fn().mockResolvedValue(0),
  cancelApprSpy: vi.fn().mockResolvedValue(0),
}));
vi.mock('../../services/agentRun.service', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  transitionRun: transitionSpy,
}));
vi.mock('../../services/runClarification.service', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  cancelOpenClarificationsForRun: cancelClarSpy,
}));
vi.mock('../../services/runApproval.service', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  cancelOpenApprovalsForRun: cancelApprSpy,
}));

import { claimNextRun, renewLease, releaseRun, recoverInterruptedRuns } from './runQueue.service';

beforeEach(() => {
  vi.clearAllMocks();
  // $transaction passthrough: run the callback against the same mock client.
  prismaMock.$transaction.mockImplementation(async (fn: any) => fn(prismaMock));
});

const NOW = new Date('2026-07-03T12:00:00.000Z');

describe('claimNextRun', () => {
  it('returns null when no eligible run is queued', async () => {
    prismaMock.$queryRaw.mockResolvedValue([] as never);
    const claimed = await claimNextRun('worker-1', { leaseMs: 60_000, now: NOW });
    expect(claimed).toBeNull();
    expect(prismaMock.agentRun.update).not.toHaveBeenCalled();
  });

  it('claims the picked run: takes a lease, bumps attempts, returns task context', async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'r1' }] as never);
    prismaMock.agentRun.update.mockResolvedValue({
      id: 'r1',
      taskId: 't1',
      agentId: 'a1',
      adapterId: 'native',
      attempts: 1,
      task: { title: 'Build login', description: 'do it', acceptanceCriteria: ['works'] },
    } as never);

    const claimed = await claimNextRun('worker-1', { leaseMs: 60_000, now: NOW });

    // The lease + attempt bump are written under the same transaction as the pick.
    const data = (prismaMock.agentRun.update.mock.calls[0][0] as any).data;
    expect(data.claimedBy).toBe('worker-1');
    expect(data.claimedAt).toEqual(NOW);
    expect(data.leaseExpiresAt).toEqual(new Date(NOW.getTime() + 60_000));
    expect(data.attempts).toEqual({ increment: 1 });

    expect(claimed).toEqual({
      runId: 'r1',
      taskId: 't1',
      agentId: 'a1',
      adapterId: 'native',
      attempts: 1,
      task: { title: 'Build login', description: 'do it', acceptanceCriteria: ['works'] },
    });
  });
});

describe('renewLease', () => {
  it('extends the lease only while this worker still holds it (true)', async () => {
    prismaMock.agentRun.updateMany.mockResolvedValue({ count: 1 } as never);
    const held = await renewLease('r1', 'worker-1', 60_000, NOW);
    expect(held).toBe(true);
    const where = (prismaMock.agentRun.updateMany.mock.calls[0][0] as any).where;
    expect(where).toEqual({ id: 'r1', claimedBy: 'worker-1' });
  });

  it('returns false when the lease was already stolen (reclaimed)', async () => {
    prismaMock.agentRun.updateMany.mockResolvedValue({ count: 0 } as never);
    expect(await renewLease('r1', 'worker-1', 60_000, NOW)).toBe(false);
  });
});

describe('releaseRun', () => {
  it('clears the lease scoped to the holding worker', async () => {
    prismaMock.agentRun.updateMany.mockResolvedValue({ count: 1 } as never);
    await releaseRun('r1', 'worker-1');
    const call = prismaMock.agentRun.updateMany.mock.calls[0][0] as any;
    expect(call.where).toEqual({ id: 'r1', claimedBy: 'worker-1' });
    expect(call.data).toEqual({ claimedBy: null, claimedAt: null, leaseExpiresAt: null });
  });
});

describe('recoverInterruptedRuns', () => {
  it('fails expired-lease RUNNING runs (+cancels their questions) and requeues expired-lease QUEUED runs', async () => {
    prismaMock.agentRun.updateMany.mockResolvedValue({ count: 2 } as never); // 2 QUEUED leases cleared
    prismaMock.agentRun.findMany
      .mockResolvedValueOnce([] as never) // no crash-loopers
      .mockResolvedValueOnce([{ id: 'r1' }, { id: 'r2' }] as never) // stale RUNNING
      .mockResolvedValueOnce([] as never); // no AWAITING_INPUT

    const result = await recoverInterruptedRuns();

    // QUEUED runs: only EXPIRED leases are cleared — a live lease belongs to a
    // replica that claimed the run moments ago.
    const requeueWhere = (prismaMock.agentRun.updateMany.mock.calls[0][0] as any).where;
    expect(requeueWhere.status).toBe(RunStatus.QUEUED);
    expect(requeueWhere.leaseExpiresAt).toEqual({ lt: expect.any(Date) });

    // RUNNING runs: only those whose lease expired (or never existed) are
    // failed — a heartbeating owner on another replica is left alone.
    const failedWhere = (prismaMock.agentRun.findMany.mock.calls[1][0] as any).where;
    expect(failedWhere.status).toBe(RunStatus.RUNNING);
    expect(failedWhere.OR).toEqual([{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: expect.any(Date) } }]);

    expect(transitionSpy).toHaveBeenCalledTimes(2);
    expect(transitionSpy).toHaveBeenCalledWith('r1', RunStatus.FAILED, expect.objectContaining({ error: expect.stringMatching(/restart/i) }));
    expect(cancelClarSpy).toHaveBeenCalledTimes(2);
    expect(cancelApprSpy).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ failed: 2, requeued: 2 });
  });

  it('dead-letters a crash-looping QUEUED run instead of re-claiming it forever', async () => {
    prismaMock.agentRun.updateMany.mockResolvedValue({ count: 0 } as never);
    prismaMock.agentRun.findMany
      .mockResolvedValueOnce([{ id: 'looper', attempts: 5 }] as never) // crash-looper
      .mockResolvedValueOnce([] as never)
      .mockResolvedValueOnce([] as never);

    const result = await recoverInterruptedRuns();
    expect(transitionSpy).toHaveBeenCalledWith('looper', RunStatus.FAILED, expect.objectContaining({ error: expect.stringMatching(/crash loop/i) }));
    expect(result.failed).toBe(1);
  });

  it('fails an AWAITING_INPUT run with NO pending question/approval (invisible dead end), keeps one that has', async () => {
    prismaMock.agentRun.updateMany.mockResolvedValue({ count: 0 } as never);
    prismaMock.agentRun.findMany
      .mockResolvedValueOnce([] as never)
      .mockResolvedValueOnce([] as never)
      .mockResolvedValueOnce([{ id: 'orphan' }, { id: 'healthy' }] as never);
    // orphan: no pending rows anywhere; healthy: a PENDING clarification exists
    prismaMock.runClarificationRequest.findFirst
      .mockResolvedValueOnce(null as never) // orphan
      .mockResolvedValueOnce({ id: 'c1' } as never); // healthy
    prismaMock.runApprovalRequest.findFirst.mockResolvedValue(null as never);

    const result = await recoverInterruptedRuns();
    expect(transitionSpy).toHaveBeenCalledTimes(1);
    expect(transitionSpy).toHaveBeenCalledWith('orphan', RunStatus.FAILED, expect.objectContaining({ error: expect.stringMatching(/awaiting input/i) }));
    expect(result.failed).toBe(1);
  });
});

describe('claim scheduling policy (fair-share + org/project caps)', () => {
  it('orders least-loaded-project first, then priority/FIFO, and fences org + project caps', async () => {
    prismaMock.$transaction.mockImplementation(async (fn: any) => fn(prismaMock));
    prismaMock.$queryRaw.mockResolvedValue([]);
    await claimNextRun('w1', { leaseMs: 60_000, now: NOW });
    // Assert the shape of the scheduling SQL (Prisma.sql templates expose .strings).
    // The real behavioral proof (fairness + cap enforcement against live rows)
    // is in runQueue.fairness.real.test.ts — this only pins the query shape.
    const sqlArg = prismaMock.$queryRaw.mock.calls[0][0] as { strings?: string[] };
    const sql = (sqlArg.strings ?? []).join('?');
    // Fair-share: least-loaded project wins, priority/FIFO break ties.
    expect(sql).toContain('ORDER BY COALESCE(lp.live, 0) ASC, r."priority" DESC, r."createdAt" ASC');
    // Live-per-project CTE drives both the ordering and the project cap.
    expect(sql).toContain('WITH live_by_project AS');
    // Org cap fence (unchanged).
    expect(sql).toContain('< o."maxConcurrentRuns"');
    // Project cap fence (new).
    expect(sql).toContain('COALESCE(lp.live, 0) < p."maxConcurrentRuns"');
  });
});

import '../test/prismaMock';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import { ApprovalStatus } from '@prisma/client';
import { NotFoundError, ValidationError } from '../utils/errors';
import {
  createApproval,
  recordApprovalDecision,
  cancelOpenApprovalsForRun,
  getResumableApproval,
} from './runApproval.service';

beforeEach(() => vi.clearAllMocks());

describe('getResumableApproval', () => {
  it('returns the most recently decided approval (action + verdict + reason)', async () => {
    prismaMock.runApprovalRequest.findFirst.mockResolvedValue({ action: 'open_pr', status: ApprovalStatus.APPROVED, reason: null } as never);
    const appr = await getResumableApproval('r1');
    expect(appr).toEqual({ action: 'open_pr', status: ApprovalStatus.APPROVED, reason: null });
    const where = (prismaMock.runApprovalRequest.findFirst.mock.calls[0][0] as any).where;
    expect(where.status.in).toEqual([ApprovalStatus.APPROVED, ApprovalStatus.REJECTED]);
  });

  it('returns null when nothing has been decided', async () => {
    prismaMock.runApprovalRequest.findFirst.mockResolvedValue(null as never);
    expect(await getResumableApproval('r1')).toBeNull();
  });
});

describe('createApproval', () => {
  it('opens a PENDING approval on the run', async () => {
    prismaMock.runApprovalRequest.create.mockResolvedValue({ id: 'a1' } as never);
    const created = await createApproval({ runId: 'r1', taskId: 't1', action: 'open_pr', summary: 'open_pr: Add login' });
    expect(prismaMock.runApprovalRequest.create).toHaveBeenCalledWith({
      data: { runId: 'r1', action: 'open_pr', summary: 'open_pr: Add login', detail: null },
    });
    expect(created.id).toBe('a1');
  });
});

// The decision is a CONDITIONAL update (`updateMany ... where status=PENDING`)
// rather than read-check-write, so that two simultaneous deciders cannot both
// win. See `concurrencyRaces.real.test.ts` for the race these shapes prevent —
// a mock cannot demonstrate an interleaving, only the call shape.
describe('recordApprovalDecision', () => {
  const pending = (status: ApprovalStatus = ApprovalStatus.PENDING) =>
    ({ id: 'a1', status, runId: 'r1', run: { taskId: 't1' } }) as never;

  it('marks APPROVED on approve', async () => {
    prismaMock.runApprovalRequest.updateMany.mockResolvedValue({ count: 1 } as never);
    prismaMock.runApprovalRequest.findUnique.mockResolvedValue(pending(ApprovalStatus.APPROVED));
    prismaMock.runApprovalRequest.findUniqueOrThrow.mockResolvedValue({ id: 'a1' } as never);

    const res = await recordApprovalDecision({ approvalId: 'a1', approved: true, userId: 'u1' });

    // The PENDING predicate must be part of the WHERE, not a prior read.
    expect(prismaMock.runApprovalRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'a1', status: ApprovalStatus.PENDING },
        data: expect.objectContaining({ status: ApprovalStatus.APPROVED, decidedById: 'u1' }),
      }),
    );
    expect(res).toMatchObject({ runId: 'r1', taskId: 't1' });
  });

  it('marks REJECTED (with reason) on reject', async () => {
    prismaMock.runApprovalRequest.updateMany.mockResolvedValue({ count: 1 } as never);
    prismaMock.runApprovalRequest.findUnique.mockResolvedValue(pending(ApprovalStatus.REJECTED));
    prismaMock.runApprovalRequest.findUniqueOrThrow.mockResolvedValue({ id: 'a1' } as never);

    await recordApprovalDecision({ approvalId: 'a1', approved: false, reason: 'wrong base', userId: 'u1' });

    expect(prismaMock.runApprovalRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: ApprovalStatus.REJECTED, reason: 'wrong base' }),
      }),
    );
  });

  it('rejects deciding an approval that is not PENDING', async () => {
    // count 0 = the conditional update matched nothing: already decided, or
    // another decider won the race.
    prismaMock.runApprovalRequest.updateMany.mockResolvedValue({ count: 0 } as never);
    prismaMock.runApprovalRequest.findUnique.mockResolvedValue(pending(ApprovalStatus.APPROVED));
    await expect(recordApprovalDecision({ approvalId: 'a1', approved: true, userId: 'u1' }))
      .rejects.toBeInstanceOf(ValidationError);
  });

  it('throws NotFoundError for a missing approval', async () => {
    prismaMock.runApprovalRequest.updateMany.mockResolvedValue({ count: 0 } as never);
    prismaMock.runApprovalRequest.findUnique.mockResolvedValue(null as never);
    await expect(recordApprovalDecision({ approvalId: 'nope', approved: true, userId: 'u1' }))
      .rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('cancelOpenApprovalsForRun', () => {
  it('closes every still-PENDING approval and reports the count', async () => {
    prismaMock.runApprovalRequest.updateMany.mockResolvedValue({ count: 1 } as never);
    expect(await cancelOpenApprovalsForRun('r1')).toBe(1);
    expect(prismaMock.runApprovalRequest.updateMany).toHaveBeenCalledWith({
      where: { runId: 'r1', status: ApprovalStatus.PENDING },
      data: { status: ApprovalStatus.CANCELLED },
    });
  });
});

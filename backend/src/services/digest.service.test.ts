import './../test/prismaMock';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import { buildDigest } from './digest.service';

// The dev .env may configure a REAL model — a unit test must never call it
// (non-deterministic + spends tokens). Force the deterministic-narrative path.
vi.mock('../modules/agent-runtime/runtime/model/factory', () => ({
  modelClientFromEnv: () => {
    throw new Error('no model in unit tests');
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.agentRun.count.mockResolvedValue(0 as never);
  prismaMock.taskStatusHistory.count.mockResolvedValue(0 as never);
  prismaMock.agentRun.aggregate.mockResolvedValue({ _sum: { totalTokens: 0 } } as never);
  vi.mocked(prismaMock.agentRun.groupBy).mockResolvedValue([] as never);
  prismaMock.runClarificationRequest.count.mockResolvedValue(0 as never);
  prismaMock.runApprovalRequest.count.mockResolvedValue(0 as never);
});

describe('buildDigest', () => {
  it('assembles org-scoped stats and a narrative (deterministic when no model)', async () => {
    // count is called 5 times: succeeded, failed, cancelled, awaitingReview last.
    prismaMock.agentRun.count
      .mockResolvedValueOnce(3 as never)  // succeeded
      .mockResolvedValueOnce(1 as never)  // failed
      .mockResolvedValueOnce(0 as never)  // cancelled
      .mockResolvedValueOnce(2 as never); // awaiting review
    prismaMock.taskStatusHistory.count.mockResolvedValue(4 as never);
    prismaMock.agentRun.aggregate.mockResolvedValue({ _sum: { totalTokens: 123_456 } } as never);
    vi.mocked(prismaMock.agentRun.groupBy).mockResolvedValue([{ agentId: 'a1' }, { agentId: 'a2' }] as never);
    prismaMock.runClarificationRequest.count.mockResolvedValue(1 as never);
    prismaMock.runApprovalRequest.count.mockResolvedValue(1 as never);

    const digest = await buildDigest('org1', 24);
    expect(digest).toMatchObject({
      windowHours: 24, runsSucceeded: 3, runsFailed: 1, tasksCompleted: 4,
      tokensSpent: 123_456, activeAgents: 2,
      pendingQuestions: 1, pendingApprovals: 1, awaitingReview: 2,
    });
    // No model configured in tests → the deterministic narrative carries the facts.
    expect(digest.narrative).toContain('1 run(s) failed');
    expect(digest.narrative).toContain('2 review(s)');
    expect(digest.generatedAt).toBeTruthy();
  });

  it('clamps a silly window to the 1–168h range', async () => {
    const digest = await buildDigest('org1', 10_000);
    expect(digest.windowHours).toBe(168);
  });
});

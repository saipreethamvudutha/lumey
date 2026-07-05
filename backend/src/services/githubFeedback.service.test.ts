import '../test/prismaMock';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import { processFeedbackEvent } from './githubFeedback.service';

const { appendSpy, transitionSpy } = vi.hoisted(() => ({ appendSpy: vi.fn(), transitionSpy: vi.fn() }));
vi.mock('./runTranscript.service', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  appendReviewFeedback: appendSpy,
}));
vi.mock('./agentRun.service', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  transitionRun: transitionSpy,
}));

const REVIEW = {
  action: 'submitted',
  review: { id: 501, state: 'changes_requested', body: 'Please rename the helper.', user: { login: 'suresh', type: 'User' } },
  pull_request: { number: 42 },
  repository: { full_name: 'exargen/bountipos' },
};

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.runPullRequest.findUnique.mockResolvedValue({ runId: 'r1' } as never);
  prismaMock.agentRun.findUnique.mockResolvedValue({ id: 'r1', status: 'AWAITING_REVIEW' } as never);
  prismaMock.agentRun.update.mockResolvedValue({} as never);
  appendSpy.mockResolvedValue(true);
});

describe('processFeedbackEvent', () => {
  it('changes-requested review re-engages the parked run', async () => {
    const result = await processFeedbackEvent('pull_request_review', REVIEW as never);
    expect(result).toEqual({ runId: 'r1', requeued: true });
    expect(prismaMock.runPullRequest.findUnique).toHaveBeenCalledWith({
      where: { externalId: 'exargen/bountipos#42' }, select: { runId: true },
    });
    expect(appendSpy.mock.calls[0][1]).toContain('requested changes');
    expect(appendSpy.mock.calls[0][2]).toBe('[gh-review:501]');
    expect(transitionSpy).toHaveBeenCalledWith('r1', 'QUEUED', expect.anything());
  });

  it('@lumey PR comment re-engages; plain comments do not', async () => {
    const comment = {
      action: 'created',
      comment: { id: 88, body: '@lumey also add a unit test please', user: { login: 'suresh', type: 'User' } },
      issue: { number: 42, pull_request: {} },
      repository: { full_name: 'exargen/bountipos' },
    };
    expect((await processFeedbackEvent('issue_comment', comment as never)).requeued).toBe(true);

    const plain = { ...comment, comment: { ...comment.comment, id: 89, body: 'nice work!' } };
    expect((await processFeedbackEvent('issue_comment', plain as never)).ignored).toBeTruthy();
  });

  it('never loops on bot comments/reviews', async () => {
    const bot = { ...REVIEW, review: { ...REVIEW.review, user: { login: 'lumey[bot]', type: 'Bot' } } };
    expect((await processFeedbackEvent('pull_request_review', bot as never)).ignored).toBeTruthy();
    expect(transitionSpy).not.toHaveBeenCalled();
  });

  it('only AWAITING_REVIEW runs re-engage', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({ id: 'r1', status: 'RUNNING' } as never);
    const result = await processFeedbackEvent('pull_request_review', REVIEW as never);
    expect(result.ignored).toContain('RUNNING');
    expect(transitionSpy).not.toHaveBeenCalled();
  });

  it('redelivery is a no-op (marker already in the transcript)', async () => {
    appendSpy.mockResolvedValue(false);
    const result = await processFeedbackEvent('pull_request_review', REVIEW as never);
    expect(result.ignored).toContain('already applied');
    expect(transitionSpy).not.toHaveBeenCalled();
  });

  it('PRs not opened by an agent are ignored', async () => {
    prismaMock.runPullRequest.findUnique.mockResolvedValue(null);
    expect((await processFeedbackEvent('pull_request_review', REVIEW as never)).ignored).toContain('not from an agent run');
  });
});

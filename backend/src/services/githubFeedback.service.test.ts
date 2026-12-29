import '../test/prismaMock';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import { processFeedbackEvent } from './githubFeedback.service';

const { appendSpy, transitionSpy, getTranscriptSpy } = vi.hoisted(() => ({ appendSpy: vi.fn(), transitionSpy: vi.fn(), getTranscriptSpy: vi.fn() }));
vi.mock('./runTranscript.service', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  appendReviewFeedback: appendSpy,
  getTranscript: getTranscriptSpy,
}));
vi.mock('./agentRun.service', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  transitionRun: transitionSpy,
}));

const REVIEW = {
  action: 'submitted',
  review: { id: 501, state: 'changes_requested', body: 'Please rename the helper.', user: { login: 'sam', type: 'User' }, author_association: 'MEMBER' },
  pull_request: { number: 42 },
  repository: { full_name: 'acme/cornerpos' },
};

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.runPullRequest.findUnique.mockResolvedValue({ runId: 'r1', state: 'OPEN' } as never);
  prismaMock.agentRun.findUnique.mockResolvedValue({ id: 'r1', status: 'AWAITING_REVIEW' } as never);
  prismaMock.agentRun.update.mockResolvedValue({} as never);
  appendSpy.mockResolvedValue(true);
});

describe('processFeedbackEvent', () => {
  it('changes-requested review re-engages the parked run', async () => {
    const result = await processFeedbackEvent('pull_request_review', REVIEW as never);
    expect(result).toEqual({ runId: 'r1', requeued: true });
    expect(prismaMock.runPullRequest.findUnique).toHaveBeenCalledWith({
      where: { externalId: 'acme/cornerpos#42' }, select: { runId: true, state: true },
    });
    expect(appendSpy.mock.calls[0][1]).toContain('requested changes');
    expect(appendSpy.mock.calls[0][2]).toBe('[gh-review:501]');
    expect(transitionSpy).toHaveBeenCalledWith('r1', 'QUEUED', expect.anything());
  });

  it('@lumey PR comment re-engages; plain comments do not', async () => {
    const comment = {
      action: 'created',
      comment: { id: 88, body: '@lumey also add a unit test please', user: { login: 'sam', type: 'User' }, author_association: 'MEMBER' },
      issue: { number: 42, pull_request: {} },
      repository: { full_name: 'acme/cornerpos' },
    };
    expect((await processFeedbackEvent('issue_comment', comment as never)).requeued).toBe(true);

    const plain = { ...comment, comment: { ...comment.comment, id: 89, body: 'nice work!' } };
    expect((await processFeedbackEvent('issue_comment', plain as never)).ignored).toBeTruthy();
  });

  it.each(['NONE', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', undefined])('ignores feedback from someone without write access (%s)', async (author_association) => {
    // Anyone can comment on a public repository; an agent that can push code must
    // not take instructions from them.
    const outsider = { ...REVIEW, review: { ...REVIEW.review, author_association } };
    expect((await processFeedbackEvent('pull_request_review', outsider as never)).ignored).toMatch(/not a repository/);
    expect(appendSpy).not.toHaveBeenCalled();
    expect(transitionSpy).not.toHaveBeenCalled();
  });

  it('never loops on bot comments/reviews', async () => {
    const bot = { ...REVIEW, review: { ...REVIEW.review, user: { login: 'lumey[bot]', type: 'Bot' }, author_association: 'MEMBER' } };
    expect((await processFeedbackEvent('pull_request_review', bot as never)).ignored).toBeTruthy();
    expect(transitionSpy).not.toHaveBeenCalled();
  });

  it('a RUNNING run CAPTURES the feedback (transcript append) without a transition', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({ id: 'r1', status: 'RUNNING' } as never);
    const result = await processFeedbackEvent('pull_request_review', REVIEW as never);
    expect(result.captured).toBe(true); // reviewer B's comment is no longer dropped
    expect(appendSpy).toHaveBeenCalled();
    expect(transitionSpy).not.toHaveBeenCalled();
  });

  it('a terminal run is not re-engaged and nothing is appended', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({ id: 'r1', status: 'SUCCEEDED' } as never);
    const result = await processFeedbackEvent('pull_request_review', REVIEW as never);
    expect(result.ignored).toContain('SUCCEEDED');
    expect(appendSpy).not.toHaveBeenCalled();
  });

  it('a run under a LIVE lease is left alone (a live loop would clobber the append)', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({
      id: 'r1', status: 'RUNNING', claimedBy: 'worker-1', leaseExpiresAt: new Date(Date.now() + 60_000),
    } as never);
    const result = await processFeedbackEvent('pull_request_review', REVIEW as never);
    expect(result.ignored).toMatch(/busy/i);
    expect(appendSpy).not.toHaveBeenCalled();
  });

  it('a run parked on a tool call is left alone (appending would brick its resume)', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({ id: 'r1', status: 'AWAITING_INPUT' } as never);
    getTranscriptSpy.mockResolvedValue({
      messages: [{ role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'ask_human', arguments: '{}' }] }],
    } as never);
    const result = await processFeedbackEvent('pull_request_review', REVIEW as never);
    expect(result.ignored).toMatch(/busy/i);
    expect(appendSpy).not.toHaveBeenCalled();
    getTranscriptSpy.mockResolvedValue(null as never); // restore default
  });

  it('a merged PR no longer re-engages (dead branch)', async () => {
    prismaMock.runPullRequest.findUnique.mockResolvedValue({ runId: 'r1', state: 'MERGED' } as never);
    const result = await processFeedbackEvent('pull_request_review', REVIEW as never);
    expect(result.ignored).toContain('MERGED');
    expect(appendSpy).not.toHaveBeenCalled();
  });

  it('redelivery self-heals a crashed re-engage: marker present + still AWAITING_REVIEW → transition completes', async () => {
    appendSpy.mockResolvedValue(false); // marker already in the transcript
    getTranscriptSpy.mockResolvedValue({ messages: [{ role: 'user', content: 'feedback [gh-review:501]' }] } as never);
    const result = await processFeedbackEvent('pull_request_review', REVIEW as never);
    expect(result.requeued).toBe(true);
    expect(transitionSpy).toHaveBeenCalledWith('r1', 'QUEUED', expect.anything());
  });

  it('redelivery with no transcript at all is refused', async () => {
    appendSpy.mockResolvedValue(false);
    getTranscriptSpy.mockResolvedValue(null as never);
    const result = await processFeedbackEvent('pull_request_review', REVIEW as never);
    expect(result.ignored).toContain('no transcript');
    expect(transitionSpy).not.toHaveBeenCalled();
  });

  it('an inline review comment (pull_request_review_comment) re-engages with the comment text', async () => {
    const inline = {
      action: 'created',
      comment: { id: 777, body: 'This helper leaks the handle.', user: { login: 'sam', type: 'User' }, author_association: 'MEMBER', path: 'src/io.ts', line: 12 },
      pull_request: { number: 42 },
      repository: { full_name: 'acme/cornerpos' },
    };
    const result = await processFeedbackEvent('pull_request_review_comment', inline as never);
    expect(result.requeued).toBe(true);
    expect(appendSpy.mock.calls[0][1]).toContain('leaks the handle');
    expect(appendSpy.mock.calls[0][1]).toContain('src/io.ts');
    expect(appendSpy.mock.calls[0][2]).toBe('[gh-review-comment:777]');
  });

  it('PRs not opened by an agent are ignored', async () => {
    prismaMock.runPullRequest.findUnique.mockResolvedValue(null);
    expect((await processFeedbackEvent('pull_request_review', REVIEW as never)).ignored).toContain('not from an agent run');
  });
});

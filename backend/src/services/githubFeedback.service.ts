/**
 * PR feedback loop — the reviewer's comment re-engages the run.
 *
 * When a human reviews an agent's PR (a review with a body, or a comment
 * mentioning @lumey), the feedback is appended to the run's durable
 * transcript as a user turn and the run is re-enqueued
 * (AWAITING_REVIEW → QUEUED). A worker rehydrates the loop from the
 * transcript, the agent reads the feedback, revises, and pushes to the SAME
 * branch/PR — the loop closes without a human copying anything anywhere.
 *
 * Guards: only runs parked in AWAITING_REVIEW re-engage (a running or dead
 * run is left alone); each comment re-engages at most once (an idempotency
 * marker rides inside the transcript, so redelivery is a no-op); the agent's
 * own comments never trigger it (bot-loop protection); and only people with
 * write-level standing in the repository are heard. On a public repository anyone
 * can comment, and this text becomes an instruction to an agent that can push code.
 */
import { PrState, RunStatus } from '@prisma/client';
import prisma from '../config/database';
import { logger } from '../lib/logger';
import { transitionRun } from './agentRun.service';
import { appendReviewFeedback, getTranscript, pendingParkCalls } from './runTranscript.service';
import { isTerminal } from '../lib/runLifecycle';

/** Mentioning this handle in a plain PR comment addresses the agent. */
export const AGENT_MENTION = '@lumey';

/** GitHub's `author_association` values that may instruct an agent. Missing means no. */
const TRUSTED_ASSOCIATIONS: ReadonlySet<string> = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

function isTrustedAuthor(payload: GitHubFeedbackEvent): boolean {
  return TRUSTED_ASSOCIATIONS.has((payload.review ?? payload.comment)?.author_association ?? '');
}

export interface GitHubFeedbackEvent {
  action: string;
  review?: { id: number; state?: string; body?: string | null; user?: { login?: string; type?: string }; author_association?: string } | null;
  comment?: { id: number; body?: string | null; user?: { login?: string; type?: string }; path?: string | null; line?: number | null; author_association?: string } | null;
  issue?: { number?: number; pull_request?: unknown } | null;
  pull_request?: { number?: number } | null;
  repository?: { full_name?: string } | null;
}

export type FeedbackEventKind = 'pull_request_review' | 'issue_comment' | 'pull_request_review_comment';

/** Extract (prNumber, feedback, commentId) if this event addresses the agent. */
function extractFeedback(kind: FeedbackEventKind, payload: GitHubFeedbackEvent):
  | { prNumber: number; feedback: string; markerId: string }
  | null {
  // Inline diff comments (pull_request_review_comment): a changes-requested
  // review whose substance lives entirely in inline comments used to reach the
  // agent as "(no written comment)". Fold each inline comment in directly.
  if (kind === 'pull_request_review_comment') {
    if (payload.action !== 'created') return null;
    const comment = payload.comment;
    const prNumber = payload.pull_request?.number;
    if (!comment?.body || !prNumber) return null;
    if (comment.user?.type === 'Bot') return null;
    const where = comment.path ? ` on \`${comment.path}\`${comment.line ? ` line ${comment.line}` : ''}` : '';
    const feedback = [
      `${comment.user?.login ?? 'A reviewer'} left an inline review comment${where} on your pull request:`,
      comment.body,
      'Address the comment on the same branch and update the pull request.',
    ].join('\n\n');
    return { prNumber, feedback, markerId: `gh-review-comment:${comment.id}` };
  }

  if (kind === 'pull_request_review') {
    if (payload.action !== 'submitted') return null;
    const review = payload.review;
    const prNumber = payload.pull_request?.number;
    if (!review || !prNumber) return null;
    if (review.user?.type === 'Bot') return null; // never loop on bot reviews
    // A changes-requested review always re-engages; a plain comment review
    // only when it has something to say.
    const body = review.body?.trim();
    if (review.state !== 'changes_requested' && !body) return null;
    const feedback = [
      `The reviewer ${review.user?.login ?? 'a human'} ${review.state === 'changes_requested' ? 'requested changes' : 'commented'} on your pull request:`,
      body || '(no written comment — re-check the acceptance criteria and CI results)',
      'Revise the work on the same branch and update the pull request.',
    ].join('\n\n');
    return { prNumber, feedback, markerId: `gh-review:${review.id}` };
  }

  // issue_comment: only PR comments (issue.pull_request present) that mention the agent.
  if (payload.action !== 'created') return null;
  const comment = payload.comment;
  const prNumber = payload.issue?.pull_request ? payload.issue?.number : undefined;
  if (!comment?.body || !prNumber) return null;
  if (comment.user?.type === 'Bot') return null;
  if (!comment.body.toLowerCase().includes(AGENT_MENTION)) return null;
  const feedback = [
    `${comment.user?.login ?? 'A human'} commented on your pull request:`,
    comment.body,
    'Address the comment on the same branch and update the pull request.',
  ].join('\n\n');
  return { prNumber, feedback, markerId: `gh-comment:${comment.id}` };
}

/** Handle a review/comment webhook event for this project's repo. */
export async function processFeedbackEvent(
  kind: FeedbackEventKind,
  payload: GitHubFeedbackEvent,
): Promise<{ runId?: string; requeued?: boolean; captured?: boolean; ignored?: string }> {
  const extracted = extractFeedback(kind, payload);
  if (!extracted) return { ignored: 'not agent-addressed feedback' };
  if (!isTrustedAuthor(payload)) {
    logger.warn({ marker: extracted.markerId, repo: payload.repository?.full_name }, '[github-feedback] ignored: author has no write access to the repository');
    return { ignored: 'author is not a repository owner, member or collaborator' };
  }
  const repo = payload.repository?.full_name;
  if (!repo) return { ignored: 'no repository in payload' };

  // The PR the reviewer is talking about → the run that opened it.
  const link = await prisma.runPullRequest.findUnique({
    where: { externalId: `${repo}#${extracted.prNumber}` },
    select: { runId: true, state: true },
  });
  if (!link) return { ignored: 'PR is not from an agent run' };
  // A merged/closed PR is a finished conversation — re-engaging would push
  // revisions onto a dead branch.
  if (link.state !== PrState.OPEN) {
    return { runId: link.runId, ignored: `PR is ${link.state} — feedback no longer re-engages` };
  }

  const run = await prisma.agentRun.findUnique({
    where: { id: link.runId },
    select: { id: true, status: true, claimedBy: true, leaseExpiresAt: true },
  });
  if (!run) return { ignored: 'run gone' };

  const marker = `[${extracted.markerId}]`;
  if (isTerminal(run.status)) {
    return { runId: run.id, ignored: `run is ${run.status} — terminal runs are not re-engaged` };
  }

  // Only append when it's SAFE to mutate the stored transcript:
  //   - no live loop owns the run (a live lease means an in-memory transcript
  //     will overwrite our append on its next per-turn persist → lost feedback);
  //   - the stored transcript is NOT parked on a tool call (appending a user
  //     turn after a parked assistant turn breaks pendingParkCalls, bricking the
  //     clarification/approval resume).
  // If either is unsafe, DON'T corrupt the transcript — tell the reviewer to
  // comment again once the run is awaiting review (honest over lossy).
  const hasLiveLease = run.claimedBy != null && run.leaseExpiresAt != null && run.leaseExpiresAt.getTime() > Date.now();
  const stored = await getTranscript(run.id);
  const isParked = stored ? pendingParkCalls(stored.messages) != null : false;
  if (hasLiveLease || isParked) {
    return { runId: run.id, ignored: 'run is busy (executing or awaiting a human) — comment again once it is awaiting review' };
  }

  const appended = await appendReviewFeedback(run.id, extracted.feedback, marker);

  if (run.status !== RunStatus.AWAITING_REVIEW) {
    if (!appended) return { runId: run.id, ignored: 'feedback already applied or no transcript' };
    logger.info({ runId: run.id, marker: extracted.markerId, status: run.status }, '[github-feedback] feedback captured for a non-parked run');
    return { runId: run.id, captured: true };
  }

  if (!appended) {
    // Self-heal: a previous delivery crashed AFTER the append but BEFORE the
    // re-enqueue — marker present, run still AWAITING_REVIEW. GitHub's
    // redelivery must finish the job, not no-op forever.
    const stored = await getTranscript(run.id);
    const alreadyApplied = stored?.messages.some((m) => typeof m.content === 'string' && m.content.includes(marker)) ?? false;
    if (!alreadyApplied) return { runId: run.id, ignored: 'no transcript to re-engage' };
  }

  await transitionRun(run.id, RunStatus.QUEUED, { summary: 'PR review feedback — re-queued to revise.' });
  await prisma.agentRun.update({
    where: { id: run.id },
    data: { claimedBy: null, claimedAt: null, leaseExpiresAt: null, attempts: 0 },
  });
  logger.info({ runId: run.id, marker: extracted.markerId }, '[github-feedback] run re-engaged by review feedback');
  return { runId: run.id, requeued: true };
}

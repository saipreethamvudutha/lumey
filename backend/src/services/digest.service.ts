/**
 * The chief-of-staff digest — a board-level briefing of what the agent fleet
 * did and what needs a human, synthesised for the org over a window (default
 * 24h). This is the "walk in with coffee, know everything" view:
 *
 *   - delivery: runs succeeded / failed / cancelled, tasks completed, tokens spent;
 *   - attention: what's waiting on a human RIGHT NOW (questions, approvals,
 *     reviews) — the same sources as the attention lane, counted;
 *   - a narrative briefing: model-written when a model is configured (the
 *     digest IS an agent product), with a deterministic fallback so the panel
 *     never comes up empty on a model-less deployment.
 *
 * Org-scoped end to end; computed on demand (no stored rows to go stale).
 */
import { ApprovalStatus, ClarificationStatus, RunStatus } from '@prisma/client';
import prisma from '../config/database';
import { logger } from '../lib/logger';
import { modelClientFromEnv } from '../modules/agent-runtime/runtime/model/factory';

export interface DigestStats {
  readonly windowHours: number;
  readonly runsSucceeded: number;
  readonly runsFailed: number;
  readonly runsCancelled: number;
  readonly tasksCompleted: number;
  readonly tokensSpent: number;
  readonly activeAgents: number;
  /** Waiting on a human right now (not window-bound). */
  readonly pendingQuestions: number;
  readonly pendingApprovals: number;
  readonly awaitingReview: number;
}

export interface Digest extends DigestStats {
  /** The chief-of-staff briefing (model-written or deterministic). */
  readonly narrative: string;
  readonly generatedAt: string;
}

async function collectStats(organizationId: string, windowHours: number): Promise<DigestStats> {
  const since = new Date(Date.now() - windowHours * 3_600_000);
  const org = { organizationId };

  const [succeeded, failed, cancelled, tasksCompleted, tokenAgg, agents, questions, approvals, reviews] = await Promise.all([
    prisma.agentRun.count({ where: { ...org, status: RunStatus.SUCCEEDED, endedAt: { gte: since } } }),
    prisma.agentRun.count({ where: { ...org, status: RunStatus.FAILED, endedAt: { gte: since } } }),
    prisma.agentRun.count({ where: { ...org, status: RunStatus.CANCELLED, endedAt: { gte: since } } }),
    prisma.taskStatusHistory.count({
      where: { toStatus: 'DONE', changedAt: { gte: since }, task: { project: org } },
    }),
    prisma.agentRun.aggregate({ where: { ...org, endedAt: { gte: since } }, _sum: { totalTokens: true } }),
    prisma.agentRun.groupBy({ by: ['agentId'], where: { ...org, createdAt: { gte: since } } }),
    prisma.runClarificationRequest.count({ where: { status: ClarificationStatus.PENDING, run: org } }),
    prisma.runApprovalRequest.count({ where: { status: ApprovalStatus.PENDING, run: org } }),
    prisma.agentRun.count({ where: { ...org, status: RunStatus.AWAITING_REVIEW } }),
  ]);

  return {
    windowHours,
    runsSucceeded: succeeded,
    runsFailed: failed,
    runsCancelled: cancelled,
    tasksCompleted,
    tokensSpent: tokenAgg._sum.totalTokens ?? 0,
    activeAgents: agents.length,
    pendingQuestions: questions,
    pendingApprovals: approvals,
    awaitingReview: reviews,
  };
}

/** The always-works briefing — plain sentences straight from the numbers. */
function deterministicNarrative(s: DigestStats): string {
  const parts: string[] = [];
  const delivered = s.runsSucceeded + s.tasksCompleted;
  parts.push(
    delivered > 0
      ? `In the last ${s.windowHours}h the fleet completed ${s.runsSucceeded} run(s) and ${s.tasksCompleted} task(s) reached Done, spending ${s.tokensSpent.toLocaleString()} tokens across ${s.activeAgents} agent(s).`
      : `Quiet ${s.windowHours}h — no runs completed and no tasks reached Done.`,
  );
  if (s.runsFailed > 0) parts.push(`${s.runsFailed} run(s) failed and may need a re-dispatch or a look at their error.`);
  const attention = s.pendingQuestions + s.pendingApprovals + s.awaitingReview;
  parts.push(
    attention > 0
      ? `Waiting on a human right now: ${s.pendingQuestions} question(s), ${s.pendingApprovals} approval(s), ${s.awaitingReview} review(s) — the attention lane has them ordered.`
      : 'Nothing is waiting on a human — the lane is clear.',
  );
  return parts.join(' ');
}

/** A cap so a cold/slow model can't pin the dashboard request (the model
 *  client has its own long deadline; the digest wants a snappy fallback). */
const NARRATE_TIMEOUT_MS = 12_000;

/** Model-written briefing; any failure OR slowness falls back to deterministic. */
async function narrate(stats: DigestStats): Promise<string> {
  try {
    const model = modelClientFromEnv();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), NARRATE_TIMEOUT_MS);
    try {
    const res = await model.complete({
      signal: controller.signal,
      messages: [
        {
          role: 'system',
          content:
            'You are the AI chief of staff for a software-delivery board where AI agents execute tasks. ' +
            'Write a crisp 3-5 sentence morning briefing from the stats: lead with what was delivered, flag failures worth a look, ' +
            'and end with what needs a human now. Plain prose, no headers, no bullet points, no numbers the stats don\'t contain.',
        },
        { role: 'user', content: JSON.stringify(stats) },
      ],
    });
    const text = res.content.trim();
    return text || deterministicNarrative(stats);
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    logger.debug({ err }, '[digest] model narrative unavailable/slow — deterministic fallback');
    return deterministicNarrative(stats);
  }
}

/** Build the org's digest over the window (default 24h, clamped 1–168). */
export async function buildDigest(organizationId: string, windowHours = 24): Promise<Digest> {
  const hours = Math.min(168, Math.max(1, Math.floor(windowHours) || 24));
  const stats = await collectStats(organizationId, hours);
  const narrative = await narrate(stats);
  return { ...stats, narrative, generatedAt: new Date().toISOString() };
}

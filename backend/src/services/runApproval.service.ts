/**
 * Approval service — the durable record of the human checkpoints an agent must
 * clear before a high-risk action (e.g. `open_pr`). The runtime opens a PENDING
 * approval when the agent attempts a gated action; a human approves or rejects
 * it through the API; a run that ends with open approvals cancels them. This
 * module owns the DB row + the `run.approval.*` bus facts; waking the parked
 * loop is the adapter's in-memory job, kept separate (mirrors
 * {@link file://./runClarification.service.ts}).
 */
import prisma from '../config/database';
import { withSpan } from '../observability/tracing';
import { bus } from '../kernel';
import { recordCorrections } from './agentCorrection.service';
import { NotFoundError, ValidationError } from '../utils/errors';
import { ApprovalStatus } from '@prisma/client';
import type {
  RunApprovalRequestedEvent,
  RunApprovalDecidedEvent,
} from '../modules/agent-runtime/events';

/** Open a PENDING approval on a run and announce it. Returns the created row. */
export async function createApproval(input: {
  runId: string;
  taskId: string;
  action: string;
  summary: string;
  detail?: string;
}) {
  const approval = await withSpan('approval.requested', { 'lumey.run_id': input.runId }, async () => await prisma.runApprovalRequest.create({
    data: { runId: input.runId, action: input.action, summary: input.summary, detail: input.detail ?? null },
  }));
  void bus.publish<RunApprovalRequestedEvent>({
    type: 'run.approval.requested',
    runId: input.runId,
    taskId: input.taskId,
    approvalId: approval.id,
    action: input.action,
  });
  return approval;
}

/**
 * Persist a human's decision on a PENDING approval. Validates it is still
 * decidable. Returns the run/task ids so the caller can announce the resume.
 * Does NOT wake the loop — that is the adapter's in-memory channel, driven by
 * the orchestrator.
 */
export async function recordApprovalDecision(input: {
  approvalId: string;
  approved: boolean;
  reason?: string;
  userId: string;
}) {
  // Decide with a CONDITIONAL update, not read-then-write.
  //
  // The previous shape — findUnique, check PENDING, update — is a TOCTOU race.
  // Two approvers pressing at the same instant both read PENDING, both pass the
  // check, and both write: the loser silently overwrites the winner, so a reject
  // can be turned into an approve after the loop has already acted on the
  // reject. Proven in `concurrencyRaces.real.test.ts`, where 8 simultaneous
  // deciders all succeeded.
  //
  // `updateMany ... where status = PENDING` is one statement. Postgres locks the
  // row, so the second decider re-evaluates its predicate against the committed
  // first decision, matches nothing, and is refused.
  const { count } = await prisma.runApprovalRequest.updateMany({
    where: { id: input.approvalId, status: ApprovalStatus.PENDING },
    data: {
      status: input.approved ? ApprovalStatus.APPROVED : ApprovalStatus.REJECTED,
      reason: input.reason ?? null,
      decidedById: input.userId,
      decidedAt: new Date(),
    },
  });

  const existing = await prisma.runApprovalRequest.findUnique({
    where: { id: input.approvalId },
    select: { id: true, status: true, runId: true, action: true, summary: true, run: { select: { taskId: true, agentId: true, organizationId: true, projectId: true, missionStep: { select: { missionId: true } } } } },
  });
  if (!existing) throw new NotFoundError('Approval');
  if (count === 0) {
    // Lost the race, or it was already settled before we arrived. Same answer
    // either way — and the status now reflects whoever did win.
    throw new ValidationError(`This approval is already ${existing.status.toLowerCase()}.`);
  }

  const updated = await prisma.runApprovalRequest.findUniqueOrThrow({ where: { id: input.approvalId } });
  if (!input.approved && input.reason?.trim()) {
    const { run } = existing;
    const missionId = run.missionStep?.missionId ?? null;
    await recordCorrections(
      { organizationId: run.organizationId, taskId: run.taskId, missionId, link: missionId ? `/missions/${missionId}` : `/projects/${run.projectId}/tasks/${run.taskId}` },
      input.userId, 'refused', [{ agentId: run.agentId, text: `Refused "${existing.summary}": ${input.reason.trim()}` }],
    );
  }
  void bus.publish<RunApprovalDecidedEvent>({
    type: 'run.approval.decided',
    runId: existing.runId,
    taskId: existing.run.taskId,
    approvalId: updated.id,
    approved: input.approved,
  });
  return { runId: existing.runId, taskId: existing.run.taskId, approval: updated };
}

/**
 * The most recently *decided* (approved/rejected) approval on a run — the one a
 * durable resume applies to the parked gated call. Newest-first so that if a run
 * has parked on more than one approval over its life, we get the current decision.
 * Returns just what the loop needs (the gated action, the verdict, the reason),
 * or null if none has been decided.
 */
export async function getResumableApproval(runId: string) {
  return prisma.runApprovalRequest.findFirst({
    where: { runId, status: { in: [ApprovalStatus.APPROVED, ApprovalStatus.REJECTED] } },
    orderBy: { decidedAt: 'desc' },
    select: { action: true, status: true, reason: true },
  });
}

/** What a person last decided about one action on a run; null when nobody has. */
export async function latestDecision(runId: string, action: string): Promise<boolean | null> {
  const row = await prisma.runApprovalRequest.findFirst({
    where: { runId, action, status: { in: [ApprovalStatus.APPROVED, ApprovalStatus.REJECTED] } },
    orderBy: { decidedAt: 'desc' },
    select: { status: true },
  });
  return row ? row.status === ApprovalStatus.APPROVED : null;
}

/** A run's approvals, oldest first (for the run trace / decision UI). */
export async function listApprovalsForRun(runId: string) {
  return prisma.runApprovalRequest.findMany({
    where: { runId },
    orderBy: { requestedAt: 'asc' },
  });
}

/**
 * Mark any still-open approvals on a run CANCELLED. Called when a run reaches a
 * terminal state so the inbox/trace never shows a live checkpoint on a dead run.
 * Returns how many were closed.
 */
export async function cancelOpenApprovalsForRun(runId: string): Promise<number> {
  const { count } = await prisma.runApprovalRequest.updateMany({
    where: { runId, status: ApprovalStatus.PENDING },
    data: { status: ApprovalStatus.CANCELLED },
  });
  return count;
}

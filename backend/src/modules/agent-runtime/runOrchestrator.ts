/**
 * Run orchestration — the entry point that turns "run this task" into an
 * executing run. It creates the run (QUEUED) and hands it to the selected
 * runtime adapter, which drives the lifecycle from there. Kept thin and
 * runtime-neutral; the adapter does the real work behind the seam.
 */
import { dailyTokensLeft } from '../../services/dailyTokens';
import prisma from '../../config/database';
import { logger } from '../../lib/logger';
import { recordHitlWait, recordDispatchRefused } from '../../observability/metrics';
import { ApprovalStatus, ClarificationStatus, RunStatus, UserType } from '@prisma/client';
import { ConflictError, NotFoundError, ValidationError } from '../../utils/errors';
import { createRun, transitionRun } from '../../services/agentRun.service';
import { recordClarificationAnswer } from '../../services/runClarification.service';
import { recordApprovalDecision } from '../../services/runApproval.service';
import { resolveEffectivePolicy } from '../../services/agentPolicy.service';
import { getTranscript, appendClarificationAnswer, pendingParkCalls } from '../../services/runTranscript.service';
import { ASK_HUMAN_TOOL } from './runtime/tools/askHuman';
import { isTerminal } from '../../lib/runLifecycle';
import { evaluateAgentReadiness } from '../../lib/taskReadiness';
import { getAdapter, DEFAULT_ADAPTER_ID } from './adapterRegistry';
import { listModelProviders } from './runtime/model/modelProviders';
import { envWithOrgProviders } from '../../services/modelProviderConfig.service';
import { isRunInflight } from './runExecutor';
import { STEP_UP_ACTION } from './runtime/loop/loopController';

/**
 * The durable paths below re-enqueue a run this process does not hold. If the
 * run's lease is CURRENT, another process's live loop owns it (parked runs keep
 * heartbeating) — hijacking it here would put two loops on one run. Refuse; the
 * lease lapses within a minute of that process actually dying.
 */
async function assertNotLiveElsewhere(runId: string): Promise<void> {
  const lease = await prisma.agentRun.findUnique({
    where: { id: runId },
    select: { claimedBy: true, leaseExpiresAt: true },
  });
  if (lease?.claimedBy && lease.leaseExpiresAt && lease.leaseExpiresAt > new Date()) {
    throw new ConflictError('This run is live on another server (its lease is current). Retry in a minute — the lease lapses if that server is really gone.');
  }
}

/**
 * Drop a stale lease so a worker can claim the re-enqueued run immediately. A human
 * moved the run on, so the crash-loop count starts again too.
 */
async function clearLease(runId: string): Promise<void> {
  await prisma.agentRun.update({
    where: { id: runId },
    data: { claimedBy: null, claimedAt: null, leaseExpiresAt: null, attempts: 0 },
  });
}

/**
 * True when a stored transcript shows a clarification answer ALREADY folded in
 * (trailing tool results include an `ask_human` reply) — the signature of a
 * previous durable answer that crashed after the fold but before re-enqueueing.
 */
function clarificationAlreadyFolded(messages: readonly { role: string; name?: string }[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'tool') return false; // walked past the trailing tool results
    if (m.name === ASK_HUMAN_TOOL) return true;
  }
  return false;
}

/** Refuse work nobody can do. A run with no model would only fail later, out of sight. */
export async function assertModelConnected(organizationId: string): Promise<void> {
  if (!listModelProviders(await envWithOrgProviders(organizationId)).some((p) => p.configured)) {
    throw new ConflictError('No model is connected yet. Choose one on the Models page, then try again.');
  }
}

export async function startRun(input: {
  taskId: string;
  agentId: string;
  adapterId?: string;
  /** Queue priority: higher claims first (bounded -100..100; default 0). */
  priority?: number;
  /** The person who asked for it. */
  requestedById?: string;
  /** The agent picked the card up by itself, which its policy must allow. */
  autonomous?: boolean;
}) {
  const task = await prisma.task.findUnique({
    where: { id: input.taskId },
    select: {
      id: true, title: true, description: true, acceptanceCriteria: true,
      project: { select: { organizationId: true } },
    },
  });
  if (!task) throw new NotFoundError('Task');

  // Definition of Ready — the SAME server-side rule the scheduler applies when
  // it picks a task (see agentNextTask.service via evaluateAgentReadiness),
  // enforced here so manual "Run with agent" dispatch can't bypass it. A task
  // with no checkable acceptance criterion is a poison task: the agent has
  // nothing to verify its work against. One contract, both entry points.
  const readiness = evaluateAgentReadiness(task);
  if (!readiness.ready) {
    recordDispatchRefused('not_ready');
    throw new ValidationError(`This task isn't ready for an agent — ${readiness.reason}. Add at least one acceptance criterion, then run it.`);
  }

  // Runs are agent-driven by definition — refuse to start one "as" a human.
  const agent = await prisma.user.findUnique({
    where: { id: input.agentId },
    select: { userType: true, organizationId: true, isActive: true, agentActive: true },
  });
  // Another tenant's agent gets the same answer as one that does not exist.
  if (!agent || agent.organizationId !== task.project.organizationId) throw new NotFoundError('Agent');
  if (agent.userType !== UserType.AGENT) {
    recordDispatchRefused('not_agent');
    throw new ValidationError('Runs can only be started for agent users');
  }

  // Kill switches: a deactivated account, or an agent disabled by its policy.
  const policy = await resolveEffectivePolicy(input.agentId);
  if (!agent.isActive || !agent.agentActive || !policy.enabled) {
    recordDispatchRefused('agent_disabled');
    throw new ValidationError('This agent is disabled and cannot start runs.');
  }

  if (input.autonomous && !policy.autonomous) {
    recordDispatchRefused('not_autonomous');
    throw new ValidationError('This agent is not allowed to start work by itself.');
  }
  // Checked again when a worker starts it: several can be waiting in line.
  if ((await dailyTokensLeft(input.agentId, policy.maxDailyTokens)) <= 0) {
    recordDispatchRefused('daily_limit');
    throw new ValidationError(`This agent has used its ${policy.maxDailyTokens!.toLocaleString('en-US')} tokens for the last 24 hours.`);
  }

  // Resolve the runtime up front so an unknown adapter fails before we create a
  // run that nothing will execute. With no model connected, say so instead.
  const adapterId = input.adapterId ?? DEFAULT_ADAPTER_ID;
  getAdapter(adapterId);
  if (adapterId === DEFAULT_ADAPTER_ID) await assertModelConnected(task.project.organizationId);

  // Enqueue only: persist the run QUEUED and return immediately. A background
  // worker (see runWorker.ts) claims it from the durable queue and drives the
  // lifecycle — so the run no longer dies with this request, and a burst of
  // starts is bounded by worker concurrency instead of stampeding the box. The
  // trace UI / SDK poll for progress exactly as before.
  const priority = Math.max(-100, Math.min(100, Math.trunc(input.priority ?? 0)));
  const run = await createRun({ taskId: task.id, agentId: input.agentId, adapterId, priority, requestedById: input.requestedById, autonomous: input.autonomous });
  return run;
}

/**
 * Cancel a run by delegating to the adapter that ran it — which aborts its
 * in-flight (background) work and lets the loop transition CANCELLED
 * cooperatively, or transitions directly if it's already idle. No-op if the run
 * already finished.
 */
export async function cancelRun(runId: string) {
  const run = await prisma.agentRun.findUnique({
    where: { id: runId },
    select: { status: true, adapterId: true },
  });
  if (!run) throw new NotFoundError('Run');
  if (isTerminal(run.status)) return null; // already done
  await getAdapter(run.adapterId).cancel(runId);
  return null;
}

/**
 * Stop everything an agent is doing: the other half of the kill switch. Runs in
 * this process are aborted; runs held by another server are marked CANCELLED, and
 * that server's heartbeat stops them (see runWorker). One stubborn run must not
 * shield the rest, so failures are logged and the loop carries on.
 */
export async function stopAgentRuns(agentId: string): Promise<number> {
  const live = await prisma.agentRun.findMany({
    where: { agentId, status: { notIn: [RunStatus.SUCCEEDED, RunStatus.FAILED, RunStatus.CANCELLED, RunStatus.AWAITING_REVIEW] } },
    select: { id: true },
  });
  let stopped = 0;
  for (const { id } of live) {
    try {
      await cancelRun(id);
      stopped++;
    } catch (err) {
      logger.error({ err, runId: id, agentId }, '[agent-runtime] could not stop a run of a disabled agent');
    }
  }
  return stopped;
}

/**
 * Pause a running run: suspend the loop at its next turn boundary, transcript and
 * sandbox kept alive, so it can be resumed in place. We require the run to be
 * RUNNING, executing **in this process** (`isRunInflight` — pause is in-memory),
 * and on a runtime that supports suspension. We flip the loop's pause flag first,
 * then record PAUSED, so the loop parks no later than the DB says it has.
 */
export async function pauseRun(runId: string) {
  const run = await prisma.agentRun.findUnique({
    where: { id: runId },
    select: { status: true, adapterId: true },
  });
  if (!run) throw new NotFoundError('Run');
  if (run.status !== RunStatus.RUNNING) {
    throw new ValidationError(`Only a running run can be paused (run is ${run.status}).`);
  }
  const adapter = getAdapter(run.adapterId);
  if (!adapter.pause || !isRunInflight(runId)) {
    throw new ValidationError('This run cannot be paused — its runtime does not support pausing, or it is not executing on this server.');
  }
  await adapter.pause(runId);
  try {
    await transitionRun(runId, RunStatus.PAUSED, { summary: 'Run paused by a human.' });
  } catch (err) {
    // The run raced us out of RUNNING (e.g. it parked on a clarification in the
    // same instant). Leaving the pause flag set would make the loop silently
    // park later while the DB says RUNNING — roll the flag back instead.
    await adapter.resume?.(runId).catch(() => undefined);
    throw err;
  }
  return null;
}

/**
 * Resume a paused run — two ways, transparently:
 *   1. **In-process** (the run is still executing here): lift the in-memory pause
 *      and continue in place. We move the DB to RUNNING *before* unblocking the
 *      loop, so it can't finish (→ AWAITING_REVIEW) while the DB still says PAUSED
 *      (an illegal transition).
 *   2. **Durable** (the holding process is gone — e.g. a restart): if the run has
 *      a stored transcript, re-enqueue it (PAUSED→QUEUED) so a worker rehydrates
 *      the loop from that checkpoint and continues. This is what lets a paused run
 *      survive a restart instead of being stranded.
 */
export async function resumeRun(runId: string) {
  const run = await prisma.agentRun.findUnique({
    where: { id: runId },
    select: { status: true, adapterId: true },
  });
  if (!run) throw new NotFoundError('Run');
  if (run.status !== RunStatus.PAUSED) {
    throw new ValidationError(`Only a paused run can be resumed (run is ${run.status}).`);
  }
  const adapter = getAdapter(run.adapterId);

  // Fast path — the run is still executing in *this* process: lift the in-memory
  // pause and continue in place (transcript + sandbox are live). RUNNING first, so
  // the loop can't finish while the DB still says PAUSED (an illegal transition).
  if (adapter.resume && isRunInflight(runId)) {
    await transitionRun(runId, RunStatus.RUNNING, { summary: 'Run resumed by a human.' });
    await adapter.resume(runId);
    return null;
  }

  // Durable path — the run was parked by a process that is no longer executing it
  // (e.g. a server restart). If it has a stored transcript, re-enqueue it so a
  // worker claims it and rehydrates the loop from that checkpoint. Clearing the
  // (now-stale) lease makes it immediately claimable.
  const transcript = await getTranscript(runId);
  if (transcript && transcript.messages.length > 0) {
    await assertNotLiveElsewhere(runId); // a current lease = a live loop on another server
    await transitionRun(runId, RunStatus.QUEUED, { summary: 'Run re-queued to resume from its saved transcript.' });
    await clearLease(runId);
    return null;
  }

  throw new ValidationError('This run cannot be resumed — it is not executing on this server and has no saved transcript to rehydrate from.');
}

/**
 * Answer a clarification the agent raised mid-run — two ways, transparently:
 *   1. **In-process** (the run is still executing here): wake the parked loop
 *      first (so it transitions AWAITING_INPUT→RUNNING and resumes with the
 *      answer injected as the tool result), then persist the answer. If the loop
 *      turns out not to be waiting we reject *before* writing, leaving the
 *      question PENDING for a retry rather than marking it answered on a dead run.
 *   2. **Durable** (the holding process is gone — a restart): fold the answer into
 *      the stored transcript (as the `ask_human` tool result) and re-enqueue the
 *      run (AWAITING_INPUT→QUEUED), so a worker rehydrates the loop and continues
 *      with the answer already in context.
 */
export async function answerClarification(input: { clarificationId: string; answer: string; userId: string }) {
  const clarification = await prisma.runClarificationRequest.findUnique({
    where: { id: input.clarificationId },
    select: { status: true, runId: true, askedAt: true, run: { select: { status: true, adapterId: true } } },
  });
  if (!clarification) throw new NotFoundError('Clarification');
  if (clarification.status !== ClarificationStatus.PENDING) {
    // Self-heal: a previous durable answer crashed AFTER recording the answer
    // but BEFORE re-enqueueing — the row is ANSWERED yet the run never left
    // AWAITING_INPUT. Retrying the answer must finish the job, not dead-end.
    if (
      clarification.status === ClarificationStatus.ANSWERED &&
      clarification.run.status === RunStatus.AWAITING_INPUT &&
      !isRunInflight(clarification.runId)
    ) {
      await assertNotLiveElsewhere(clarification.runId);
      await transitionRun(clarification.runId, RunStatus.QUEUED, { summary: 'Clarification answered — re-queued to resume.' });
      await clearLease(clarification.runId);
      return prisma.runClarificationRequest.findUnique({ where: { id: input.clarificationId } });
    }
    throw new ValidationError(`This clarification is already ${clarification.status.toLowerCase()}.`);
  }
  if (clarification.run.status !== RunStatus.AWAITING_INPUT) {
    throw new ValidationError(`This run is not awaiting input (it is ${clarification.run.status}).`);
  }
  const runId = clarification.runId;
  // Observability (PR3): the human just decided — record how long the run waited.
  recordHitlWait('clarification', clarification.askedAt, new Date());
  const adapter = getAdapter(clarification.run.adapterId);

  // Fast path — the run is still executing here: wake the in-memory gate.
  if (adapter.answerClarification && isRunInflight(runId)) {
    const woke = await adapter.answerClarification(runId, input.answer);
    if (!woke) {
      throw new ValidationError('This run is not currently waiting for an answer.');
    }
    return recordClarificationAnswer(input);
  }

  // Durable path — the run was orphaned by a restart. Refuse if another
  // server's live loop still owns it (current lease), then fold the answer into
  // the stored transcript and re-enqueue for rehydration.
  await assertNotLiveElsewhere(runId);
  const applied = await appendClarificationAnswer(runId, input.answer);
  if (!applied) {
    // Not an `ask_human` park — unless a PREVIOUS durable answer already folded
    // it and crashed before finishing (trailing ask_human tool result). Then
    // this retry just completes the record + re-enqueue steps.
    const folded = clarificationAlreadyFolded((await getTranscript(runId))?.messages ?? []);
    if (!folded) {
      throw new ValidationError('This run is not executing on this server and has no saved clarification to resume from.');
    }
  }
  const result = await recordClarificationAnswer(input);
  await transitionRun(runId, RunStatus.QUEUED, { summary: 'Clarification answered — re-queued to resume.' });
  await clearLease(runId);
  return result;
}

/**
 * Decide a human approval the agent is waiting on (approve or reject a gated
 * action) — two ways, like {@link answerClarification}:
 *   1. **In-process** (still executing here): wake the in-memory gate — on approve
 *      the loop runs the action, on reject it refuses and continues.
 *   2. **Durable** (orphaned by a restart): if the run parked on exactly this one
 *      gated call, record the decision and re-enqueue; the rehydrated loop then
 *      runs (or refuses) the call. A multi-tool-call turn can't be safely resumed,
 *      so it's refused (cancel to clear).
 */
export async function decideApproval(input: { approvalId: string; approved: boolean; reason?: string; userId: string }) {
  const approval = await prisma.runApprovalRequest.findUnique({
    where: { id: input.approvalId },
    select: { status: true, runId: true, action: true, requestedAt: true, run: { select: { status: true, adapterId: true } } },
  });
  if (!approval) throw new NotFoundError('Approval');
  if (approval.status !== ApprovalStatus.PENDING) {
    // Self-heal: a previous durable decide crashed AFTER recording the verdict
    // but BEFORE re-enqueueing — decided row, run still AWAITING_INPUT.
    // Retrying the decision must finish the re-enqueue, not dead-end.
    if (
      (approval.status === ApprovalStatus.APPROVED || approval.status === ApprovalStatus.REJECTED) &&
      approval.run.status === RunStatus.AWAITING_INPUT &&
      !isRunInflight(approval.runId)
    ) {
      await assertNotLiveElsewhere(approval.runId);
      await transitionRun(approval.runId, RunStatus.QUEUED, { summary: 'Approval decided — re-queued to resume.' });
      await clearLease(approval.runId);
      return prisma.runApprovalRequest.findUnique({ where: { id: input.approvalId } });
    }
    throw new ValidationError(`This approval is already ${approval.status.toLowerCase()}.`);
  }
  if (approval.run.status !== RunStatus.AWAITING_INPUT) {
    throw new ValidationError(`This run is not awaiting a decision (it is ${approval.run.status}).`);
  }
  const runId = approval.runId;
  // Observability (PR3): decision moment — record the approval wait.
  recordHitlWait('approval', approval.requestedAt, new Date());
  const adapter = getAdapter(approval.run.adapterId);

  // Fast path — the run is still executing here: wake the in-memory gate. On
  // approve the loop runs the action; on reject it refuses and continues.
  if (adapter.resolveApproval && isRunInflight(runId)) {
    const woke = await adapter.resolveApproval(runId, { approved: input.approved, reason: input.reason });
    if (!woke) {
      throw new ValidationError('This run is not currently waiting for a decision.');
    }
    return recordApprovalDecision(input);
  }

  // Durable path — the run was orphaned by a restart. We can only resume it if the
  // transcript is parked on exactly this single gated call: unlike a clarification
  // (pure data), applying the decision means *running the gated tool* on approve,
  // and a turn with other tool calls alongside it can't be safely re-driven (their
  // results weren't persisted). Record the decision, then re-enqueue — the adapter
  // hands the verdict to the rehydrated loop, which runs (or refuses) the call.
  await assertNotLiveElsewhere(runId); // a current lease = a live loop on another server
  const messages = (await getTranscript(runId))?.messages ?? [];
  const calls = pendingParkCalls(messages);
  // Moving to the API model is not a tool call: the run waits between turns, so its
  // transcript has nothing open and the re-queued run just reads the decision.
  const resumable = approval.action === STEP_UP_ACTION
    ? messages.length > 0 && !calls
    : calls?.length === 1 && calls[0].name === approval.action;
  if (!resumable) {
    throw new ValidationError('This run cannot be resumed for approval after a restart (it did not pause on a single gated action). Cancel it to clear.');
  }
  const result = await recordApprovalDecision(input);
  await transitionRun(runId, RunStatus.QUEUED, {
    summary: input.approved ? 'Action approved — re-queued to resume.' : 'Action rejected — re-queued to resume.',
  });
  await clearLease(runId);
  return result;
}

/**
 * Resolve the agent to run a task as. For now (single-agent dev), default to
 * the task's agent assignee if it is one, else the first active agent user in the
 * task's own organization. Returns null when that organization has no agents.
 */
export async function resolveRunnerAgentId(taskId: string): Promise<string | null> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      assignee: { select: { id: true, userType: true, agentActive: true } },
      project: { select: { organizationId: true } },
    },
  });
  if (!task) return null;
  if (task.assignee && task.assignee.userType === UserType.AGENT && task.assignee.agentActive) {
    return task.assignee.id;
  }
  const able = { userType: UserType.AGENT, agentActive: true, isActive: true, organizationId: task.project.organizationId };
  const pick = (where: object) => prisma.user.findFirst({ where: { ...able, ...where }, orderBy: { createdAt: 'asc' }, select: { id: true } });
  // Nobody chosen: an engineer, because most agents on the team are not allowed to write code.
  const agent = (await pick({ agentProfile: { specialty: 'ENGINEERING' } })) ?? (await pick({}));
  return agent?.id ?? null;
}

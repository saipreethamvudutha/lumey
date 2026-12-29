/**
 * Agent-run service — the platform-side lifecycle of a run, independent of any
 * runtime. A runtime adapter (M2.2) drives a run through these calls; the API
 * reads runs back. Every meaningful change appends a `RunEvent` (the trace)
 * and publishes a `run.*` fact on the kernel bus for observability.
 *
 * Runtime-neutral: no vendor concepts appear here. Sequence numbers for steps
 * and events are independent 1-based counters per run, assigned inside a
 * transaction so concurrent appends can't collide on the `(runId, seq)`
 * uniqueness.
 */
import prisma from '../config/database';
import { bus } from '../kernel';
import { ConflictError, NotFoundError } from '../utils/errors';
import { logger } from '../lib/logger';
import { recordRunTransition } from '../observability/metrics';
import { assertTransition, isTerminal } from '../lib/runLifecycle';
import { PrState, RunStatus, type RunStepType, type Prisma } from '@prisma/client';
import type {
  RunCreatedEvent,
  RunTransitionedEvent,
  RunStepRecordedEvent,
} from '../modules/agent-runtime/events';

/** Append a trace event with the next per-run sequence number. */
async function appendEvent(runId: string, type: string, payload: Record<string, unknown> = {}) {
  return prisma.$transaction(async (tx) => {
    const last = await tx.runEvent.findFirst({
      where: { runId },
      orderBy: { seq: 'desc' },
      select: { seq: true },
    });
    return tx.runEvent.create({
      data: { runId, seq: (last?.seq ?? 0) + 1, type, payload: payload as Prisma.InputJsonValue },
    });
  });
}

/** Create a QUEUED run for a task. */
export async function createRun(input: { taskId: string; agentId: string; adapterId?: string; model?: string | null; priority?: number; missionStepId?: string; requestedById?: string | null; autonomous?: boolean }) {
  // Tenancy (PR1): the run inherits its org from the task's project at
  // enqueue time — denormalized so fleet/gateway/audit rollups scope by org
  // without joins. A run for a nonexistent task was always an FK error; now
  // it fails one query earlier with a clearer message.
  const task = await prisma.task.findUnique({
    where: { id: input.taskId },
    select: { autonomyMode: true, projectId: true, project: { select: { organizationId: true } } },
  });
  if (!task) throw new NotFoundError('Task not found');
  const run = await prisma.agentRun.create({
    data: {
      taskId: input.taskId,
      agentId: input.agentId,
      organizationId: task.project.organizationId,
      // Denormalized alongside organizationId so the fair-share claim query can
      // scope per-project without joining tasks on the hot path.
      projectId: task.projectId,
      adapterId: input.adapterId ?? 'native',
      model: input.model ?? null,
      priority: input.priority ?? 0,
      missionStepId: input.missionStepId ?? null,
      requestedById: input.requestedById ?? null,
      autonomous: input.autonomous ?? false,
      // Snapshot the task's autonomy at dispatch, so changing the task later
      // never retroactively loosens a run already in flight.
      autonomyMode: task.autonomyMode,
    },
  });
  await appendEvent(run.id, 'run.created', { taskId: run.taskId, agentId: run.agentId });
  void bus.publish<RunCreatedEvent>({
    type: 'run.created',
    runId: run.id,
    taskId: run.taskId,
    agentId: run.agentId,
  });
  return run;
}

/**
 * Move a run to a new lifecycle state (validated). Stamps `startedAt` on first
 * RUNNING and `endedAt` on any terminal state. Optional `error`/`summary` are
 * recorded alongside.
 */
export async function transitionRun(
  runId: string,
  to: RunStatus,
  opts: { error?: string; summary?: string } = {},
) {
  const run = await prisma.agentRun.findUnique({ where: { id: runId } });
  if (!run) throw new NotFoundError('Run');
  assertTransition(run.status, to);

  const now = new Date();
  const data: Prisma.AgentRunUpdateInput = { status: to };
  if (to === RunStatus.RUNNING && !run.startedAt) data.startedAt = now;
  if (isTerminal(to)) data.endedAt = now;
  if (to === RunStatus.RUNNING || to === RunStatus.QUEUED) data.workEndedAt = null;
  else if ((isTerminal(to) || to === RunStatus.AWAITING_REVIEW) && !run.workEndedAt) data.workEndedAt = now;
  if (opts.error !== undefined) data.error = opts.error;
  if (opts.summary !== undefined) data.summary = opts.summary;

  // Compare-and-swap on the state we validated: read-assert-update without the
  // guard lets two concurrent transitions both pass the assert and the LAST
  // write win — e.g. a cancel overwriting SUCCEEDED after the fact. If the
  // status moved under us, the transition we validated no longer applies.
  const { count } = await prisma.agentRun.updateMany({ where: { id: runId, status: run.status }, data });
  if (count === 0) {
    const current = await prisma.agentRun.findUnique({ where: { id: runId }, select: { status: true } });
    throw new ConflictError(`Run changed state while transitioning (now ${current?.status ?? 'gone'}, expected ${run.status}) — retry or refresh.`);
  }
  const updated = (await prisma.agentRun.findUnique({ where: { id: runId } }))!;
  // Observability (PR3): counts by state entered, queue wait on first RUNNING,
  // duration at terminal — one recorder at the single lifecycle choke point.
  recordRunTransition(run, to, now, isTerminal(to));
  await appendEvent(runId, 'run.transitioned', { from: run.status, to });
  void bus.publish<RunTransitionedEvent>({
    type: 'run.transitioned',
    runId,
    taskId: run.taskId,
    from: run.status,
    to,
  });
  return updated;
}

/**
 * A person moved the card to Done, which accepts the work that waited for them. Without this the run
 * stays in everybody's inbox. One with an open pull request ends when that is merged or closed.
 */
export async function acceptFinishedRuns(taskId: string): Promise<void> {
  // The card is already Done, so a run that cannot be closed must not turn that into an error.
  const stay = (err: unknown) => logger.warn({ err, taskId }, '[runs] could not close an accepted run');
  try {
    const runs = await prisma.agentRun.findMany({
      where: { taskId, status: RunStatus.AWAITING_REVIEW, missionStepId: null, pullRequests: { none: { state: PrState.OPEN } } },
      select: { id: true },
    });
    for (const { id } of runs) await transitionRun(id, RunStatus.SUCCEEDED).catch(stay);
  } catch (err) {
    stay(err);
  }
}

/** Record a step (defaults to RUNNING) with the next per-run step sequence. */
export async function appendStep(
  runId: string,
  input: { type: RunStepType; title: string; detail?: string; tool?: string; ok?: boolean; durationMs?: number },
) {
  const exists = await prisma.agentRun.findUnique({ where: { id: runId }, select: { id: true } });
  if (!exists) throw new NotFoundError('Run');

  const step = await prisma.$transaction(async (tx) => {
    const last = await tx.runStep.findFirst({
      where: { runId },
      orderBy: { seq: 'desc' },
      select: { seq: true },
    });
    return tx.runStep.create({
      data: {
        runId,
        seq: (last?.seq ?? 0) + 1,
        type: input.type,
        title: input.title,
        detail: input.detail ?? null,
        ...(input.tool ? { tool: input.tool.slice(0, 200), ok: input.ok ?? null, durationMs: input.durationMs ?? null } : {}),
      },
    });
  });

  await appendEvent(runId, 'run.step.recorded', { stepId: step.id, seq: step.seq, stepType: step.type });
  void bus.publish<RunStepRecordedEvent>({
    type: 'run.step.recorded',
    runId,
    stepId: step.id,
    seq: step.seq,
    stepType: step.type,
    title: step.title,
  });
  return step;
}

/** Record the token usage accumulated over a run (called once, on finish). */
export async function recordUsage(
  runId: string,
  usage: { inputTokens: number; outputTokens: number; totalTokens: number },
) {
  return prisma.agentRun.update({
    where: { id: runId },
    data: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
    },
  });
}

/**
 * Durable per-run quota for the agent `create_task` tool. The count lives on
 * the run row so the cap survives a pause/resume/restart — the in-memory tool
 * counter reseeds from `getAgentTasksFiled` on every (re)dispatch, and only a
 * SUCCESSFUL filing calls `incrementAgentTasksFiled` (errors-as-data failures
 * and refusals never bump it).
 */
export async function getAgentTasksFiled(runId: string): Promise<number> {
  const run = await prisma.agentRun.findUnique({
    where: { id: runId },
    select: { agentTasksFiled: true },
  });
  return run?.agentTasksFiled ?? 0;
}

export async function incrementAgentTasksFiled(runId: string): Promise<void> {
  await prisma.agentRun.update({
    where: { id: runId },
    data: { agentTasksFiled: { increment: 1 } },
  });
}

/** Read a run with its ordered steps + trace events. */
export async function getRun(runId: string) {
  const run = await prisma.agentRun.findUnique({
    where: { id: runId },
    include: {
      steps: { orderBy: { seq: 'asc' } },
      events: { orderBy: { seq: 'asc' } },
      // The reviewer's structured brief (present once a run reaches review).
      handoff: true,
    },
  });
  if (!run) throw new NotFoundError('Run');
  return run;
}

/** List a task's runs, newest first (no steps/events — a summary view). */
export async function listRunsForTask(taskId: string) {
  return prisma.agentRun.findMany({
    where: { taskId },
    orderBy: { createdAt: 'desc' },
  });
}

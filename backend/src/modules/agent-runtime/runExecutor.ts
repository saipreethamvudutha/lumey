/**
 * Background run execution. A run executes *detached* from the request that
 * started it: the adapter drives the lifecycle to a stopping point while the
 * HTTP call returns immediately with a QUEUED run. The trace UI / SDK observe
 * progress by polling.
 *
 * Error isolation is the property it guarantees: a thrown `execute` (the adapter
 * couldn't even start) is caught, logged, and the run is forced to FAILED, so it
 * never hangs in QUEUED/RUNNING. It is invoked by the run worker pool
 * (`runWorker.ts`), which owns *when* a run executes; restart recovery lives with
 * the durable queue (`runQueue.service.ts`, `recoverInterruptedRuns`).
 */
import { RunStatus } from '@prisma/client';
import { withSpan } from '../../observability/tracing';
import prisma from '../../config/database';
import { logger } from '../../lib/logger';
import { transitionRun } from '../../services/agentRun.service';
import { isTerminal } from '../../lib/runLifecycle';
import type { RuntimeAdapter, RunContext } from './runtimeAdapter';

const inflight = new Set<string>();

export function inflightRunCount(): number {
  return inflight.size;
}

export function isRunInflight(runId: string): boolean {
  return inflight.has(runId);
}

/**
 * Start a run in the background. Returns the isolated promise so callers *may*
 * await completion (tests do); production fires and forgets — rejections are
 * already handled inside, so ignoring the return never leaks an unhandled one.
 */
export function dispatchRun(adapter: RuntimeAdapter, ctx: RunContext): Promise<void> {
  inflight.add(ctx.runId);
  // Observability (PR3): run.start is the ROOT span of a run's execution —
  // loop turns, tool calls, model requests and sandbox commands all nest under
  // it via async context, so one trace = one run.
  return withSpan('run.start', { 'lumey.run_id': ctx.runId, 'lumey.task_id': ctx.taskId }, () =>
    adapter.execute(ctx),
  )
    .catch(async (err) => {
      logger.error({ err, runId: ctx.runId }, '[agent-runtime] run execution crashed');
      await forceFail(ctx.runId, err).catch(() => undefined);
    })
    .finally(() => {
      inflight.delete(ctx.runId);
    });
}

async function forceFail(runId: string, err: unknown): Promise<void> {
  const run = await prisma.agentRun.findUnique({ where: { id: runId }, select: { status: true } });
  if (run && !isTerminal(run.status)) {
    await transitionRun(runId, RunStatus.FAILED, { error: err instanceof Error ? err.message : String(err) });
  }
}

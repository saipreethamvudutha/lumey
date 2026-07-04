/**
 * Log correlation (PR3) — one child-logger convention for the run lifecycle,
 * so every log line a run produces carries the same correlation fields and a
 * trace id when tracing is on.
 *
 * Usage at the run entry points (worker claim, orchestrator dispatch):
 *   const log = runLogger({ runId, taskId, agentId });
 *   log.info('claimed');           // → { runId, taskId, agentId, traceId? } claimed
 */
import { logger } from '../lib/logger';
import { currentTraceId } from './tracing';

export interface RunLogContext {
  runId: string;
  taskId?: string;
  agentId?: string;
  organizationId?: string;
}

export function runLogger(ctx: RunLogContext) {
  const traceId = currentTraceId();
  return logger.child(traceId ? { ...ctx, traceId } : { ...ctx });
}

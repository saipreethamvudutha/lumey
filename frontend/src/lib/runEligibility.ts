import { isAgentReady } from './agentReadiness';

/**
 * The single client-side answer to "can an agent be dispatched on this task
 * right now, and if not, why?" — shared by every surface that offers "Run with
 * agent" (the board card and the task-detail panel) so they agree on the
 * decision AND the explanation. A task that isn't runnable shows the *same*
 * reason everywhere, and the reasons mirror the server-side gates the dispatch
 * endpoint enforces (readiness + not-Done + one-run-at-a-time), so a permitted
 * click is never rejected by the backend.
 */
export interface RunEligibility {
  readonly canDispatch: boolean;
  /** Human-readable cause when not dispatchable; `null` when it can run. */
  readonly reason: string | null;
}

const TERMINAL_RUN = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED']);

export function evaluateRunEligibility(
  task:
    | { status?: string; acceptanceCriteria?: unknown; latestRun?: { status?: string } | null }
    | null
    | undefined,
  /**
   * `hasActiveRun` from the authoritative runs list (task detail) wins when
   * provided; otherwise we derive a live run from the card payload's
   * `latestRun`. Same conclusion, different data source per surface.
   */
  opts?: { hasActiveRun?: boolean },
): RunEligibility {
  if (!task) return { canDispatch: false, reason: 'Task not loaded yet.' };

  const liveRun =
    opts?.hasActiveRun ?? (!!task.latestRun && !TERMINAL_RUN.has(task.latestRun.status ?? ''));
  if (liveRun) {
    return { canDispatch: false, reason: 'A run is already in flight for this task.' };
  }
  if (task.status === 'DONE') {
    return { canDispatch: false, reason: 'This task is done — reopen it to run an agent.' };
  }
  if (!isAgentReady(task)) {
    return {
      canDispatch: false,
      reason: 'Add at least one acceptance criterion so the agent has a checkable definition of done.',
    };
  }
  return { canDispatch: true, reason: null };
}

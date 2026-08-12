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
/**
 * Why a task cannot be dispatched, as a stable value rather than a sentence.
 *
 * The full `reason` is written for a panel with room to explain; a board card
 * has a corner. A code lets each surface choose its own density without
 * string-matching prose that is free to change.
 */
export type RunBlockedCode = 'not-loaded' | 'run-in-flight' | 'task-done' | 'needs-criteria';

export interface RunEligibility {
  readonly canDispatch: boolean;
  /** Human-readable cause when not dispatchable; `null` when it can run. */
  readonly reason: string | null;
  /** Machine-readable cause, for surfaces that need a shorter label. */
  readonly code: RunBlockedCode | null;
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
  if (!task) return { canDispatch: false, reason: 'Task not loaded yet.', code: 'not-loaded' };

  const liveRun =
    opts?.hasActiveRun ?? (!!task.latestRun && !TERMINAL_RUN.has(task.latestRun.status ?? ''));
  if (liveRun) {
    return { canDispatch: false, reason: 'A run is already in flight for this task.', code: 'run-in-flight' };
  }
  if (task.status === 'DONE') {
    return { canDispatch: false, reason: 'This task is done — reopen it to run an agent.', code: 'task-done' };
  }
  if (!isAgentReady(task)) {
    return {
      canDispatch: false,
      reason: 'Add at least one acceptance criterion so the agent has a checkable definition of done.',
      code: 'needs-criteria',
    };
  }
  return { canDispatch: true, reason: null, code: null };
}

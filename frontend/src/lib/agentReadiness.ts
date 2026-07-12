/**
 * Board-side mirrors of two agent-workflow signals the backend owns, so the
 * kanban can surface them without a round-trip:
 *
 *   - `isAgentReady` — the exact "Definition of Ready for an agent" the backend
 *     scheduler gates on (backend/src/lib/taskReadiness.ts): at least one
 *     acceptance criterion with non-empty text. A task without that is a poison
 *     task the agent picker will never hand out, so the board should say so.
 *   - `runNeedsHuman` — the task's latest run is parked awaiting a person
 *     (a clarification to answer, or a finished run awaiting review). This is
 *     the throughput constraint at our scale: a parked run holds no worker slot
 *     but blocks the whole task until someone acts.
 *
 * Both read fields the card payload already carries (`acceptanceCriteria`,
 * `latestRun`), so they're pure and cheap. Kept tolerant of missing/partial
 * shapes — a stale cache must never crash a card render.
 */

/** ≥1 acceptance criterion with non-empty text — matches evaluateAgentReadiness. */
export function isAgentReady(task: { acceptanceCriteria?: unknown } | null | undefined): boolean {
  const ac = Array.isArray(task?.acceptanceCriteria) ? (task!.acceptanceCriteria as unknown[]) : [];
  return ac.some(
    (c) => c != null && typeof (c as { text?: unknown }).text === 'string' && (c as { text: string }).text.trim().length > 0,
  );
}

/** Run states that are blocked on a person: a clarification, or an awaiting review. */
const HUMAN_WAIT = new Set(['AWAITING_INPUT', 'AWAITING_REVIEW']);

/** The task's latest run is parked awaiting a human action. Null-safe. */
export function runNeedsHuman(task: { latestRun?: { status?: string } | null } | null | undefined): boolean {
  const status = task?.latestRun?.status;
  return !!status && HUMAN_WAIT.has(status);
}

/** Which human action a parked run wants, for the badge label. */
export function humanWaitKind(task: { latestRun?: { status?: string } | null } | null | undefined): 'input' | 'review' | null {
  const status = task?.latestRun?.status;
  if (status === 'AWAITING_INPUT') return 'input';
  if (status === 'AWAITING_REVIEW') return 'review';
  return null;
}

/**
 * Task status gates — the pure-ish rules that decide whether a status change is
 * allowed, extracted from `task.service.ts` (which re-exports them, so callers
 * are unchanged). Kept together because they're the one place the task lifecycle
 * invariants live:
 *
 *   - `assertLegalTransition` — the status state machine (no BACKLOG→DONE skips,
 *     no DONE→IN_REVIEW walk-backs).
 *   - `assertAssigneeForActiveStatus` — active work must have an owner.
 *   - `enforceDoneGate` — can't land on DONE with unchecked acceptance criteria.
 *   - `enforceAgentDoneGate` — an AGENT never lands a task in DONE (human review).
 *
 * Only `enforceAgentDoneGate` touches anything external (an RBAC permission
 * check); the rest are synchronous invariant guards.
 */
import { TaskStatus, UserRole } from '@prisma/client';
import { ValidationError, ForbiddenError } from '../utils/errors';
import { checkPermission } from './rbac.service';

// ─── Status state machine ─────────────────────────────────────────────────
//
// Permissive but invariant-protecting (QA finding #7):
//   - You may not skip from BACKLOG straight to DONE / IN_REVIEW. Triage
//     belongs in TODO/IN_PROGRESS so we have a trail of "this was actually
//     worked on" rather than secret instant-completes.
//   - You may not move a task back from DONE into IN_REVIEW. If something
//     was approved Done and needs more work, the right transition is to
//     reopen it as IN_PROGRESS (or de-scope to BACKLOG).
//   - Lateral no-op (X → X) is always fine — used by reorder/sortOrder paths.
//
// Anything else is allowed. The Done-gate (`acceptanceCriteria` enforcement)
// is layered on top via `enforceDoneGate`.
const ILLEGAL_TRANSITIONS: ReadonlyArray<readonly [TaskStatus, TaskStatus]> = [
  [TaskStatus.BACKLOG, TaskStatus.DONE],
  [TaskStatus.BACKLOG, TaskStatus.IN_REVIEW],
  [TaskStatus.DONE, TaskStatus.IN_REVIEW],
];

export function assertLegalTransition(from: TaskStatus, to: TaskStatus): void {
  if (from === to) return;
  for (const [bad, target] of ILLEGAL_TRANSITIONS) {
    if (from === bad && to === target) {
      throw new ValidationError(
        `Cannot move task from ${from} to ${to}. Move it through an intermediate status first.`,
      );
    }
  }
}

// Statuses that mean active, owned work. A task can't be "in progress",
// "in review", or "done" with nobody assigned — that's how work silently
// stalls (product owner 2026-06-02: tasks slid into In Progress with no owner).
// BACKLOG and TODO stay assignable-later so triage isn't blocked.
const ASSIGNEE_REQUIRED_STATUSES: ReadonlySet<TaskStatus> = new Set([
  TaskStatus.IN_PROGRESS,
  TaskStatus.IN_REVIEW,
  TaskStatus.DONE,
]);

const ACTIVE_STATUS_LABEL: Record<string, string> = {
  [TaskStatus.IN_PROGRESS]: 'In Progress',
  [TaskStatus.IN_REVIEW]: 'In Review',
  [TaskStatus.DONE]: 'Done',
};

/**
 * Refuse to move a task into an active status (In Progress / In Review /
 * Done) unless it has an owner. `effectiveAssigneeId` is the assignee the
 * task WILL have after this change — a new assigneeId in the SAME update
 * wins over the task's current one, so "assign + move" in one bulk change
 * passes. Enforced in every status-change path: moveTask (drag), updateTask
 * (drawer), and bulkUpdateTasks.
 */
export function assertAssigneeForActiveStatus(
  to: TaskStatus,
  effectiveAssigneeId: string | null | undefined,
): void {
  if (ASSIGNEE_REQUIRED_STATUSES.has(to) && !effectiveAssigneeId) {
    throw new ValidationError(
      `Assign someone before moving this task to ${ACTIVE_STATUS_LABEL[to] ?? to}. ` +
        `A task that's in progress, in review, or done must have an owner.`,
    );
  }
}

// "Done-gate": refuse to land on DONE if any acceptance criterion is still
// unchecked. Applied wherever a task can land in DONE — both `moveTask`
// (kanban drag) and `updateTask` (form save) need this to stay closed.
//
// 2026-05-23 — product owner reported the error said WHAT (count) but not WHICH
// (text). He had to dig through the modal to find the unchecked items.
// The error message now names them inline — quoted, truncated to keep
// the toast readable, with overflow count if there are many. So the
// toast reads:
//
//   Cannot mark this task Done — 2 acceptance criteria are still
//   unchecked: "Tests added", "Docs reviewed". Open the task to tick them.
//
// rather than the previous generic "2 acceptance criteria are still
// unchecked."
//
// Limit: first 3 items, then "+N more". Each item truncated to 60 chars
// so a single 500-char AC entry doesn't blow up the toast width. Falls
// back to a positional name ("Item 4") if an AC row has no text.
export function enforceDoneGate(task: { acceptanceCriteria: unknown }, newStatus: TaskStatus): void {
  if (newStatus !== TaskStatus.DONE) return;
  const ac = task.acceptanceCriteria;
  if (!Array.isArray(ac) || ac.length === 0) return;

  const uncheckedItems: string[] = ac
    .map((c: any, i: number) => {
      if (c && c.done === true) return null;
      const raw = typeof c?.text === 'string' ? c.text.trim() : '';
      const fallback = `Item ${i + 1}`;
      const label = raw.length > 0 ? raw : fallback;
      return label.length > 60 ? `${label.slice(0, 57)}…` : label;
    })
    .filter((label: string | null): label is string => label !== null);

  if (uncheckedItems.length === 0) return;

  const count = uncheckedItems.length;
  const preview = uncheckedItems.slice(0, 3).map((t) => `"${t}"`).join(', ');
  const overflow = count > 3 ? ` (+${count - 3} more)` : '';
  const noun = count === 1 ? 'criterion is' : 'criteria are';

  throw new ValidationError(
    `Cannot mark this task Done — ${count} acceptance ${noun} still unchecked: ${preview}${overflow}. Open the task to tick them.`,
  );
}

// "Agent done-gate": agents (userType='AGENT') may not transition tasks to
// DONE — that's a human-review action. Two layers of defense:
//   1. The `task.transition.done` permission is granted to every human role
//      and can be denied to any role from the RBAC matrix. This is the
//      policy expression admins manage.
//   2. The structural userType check below — even if the permission grants
//      drift, an agent never lands a task in DONE. This is the invariant
//      Slice 1 of the agent platform commits to.
//
// Called from both `moveTask` and `updateTask` so the kanban-drag and the
// task-form-save paths share the same gate.
export async function enforceAgentDoneGate(
  newStatus: TaskStatus,
  user: { userType: 'HUMAN' | 'AGENT'; role: UserRole },
): Promise<void> {
  if (newStatus !== TaskStatus.DONE) return;
  if (user.userType === 'AGENT') {
    throw new ForbiddenError(
      'Agents may not transition tasks to Done — request a human reviewer.',
    );
  }
  const canTransitionToDone = await checkPermission(user.role, 'task.transition.done');
  if (!canTransitionToDone) {
    throw new ForbiddenError(
      'You do not have permission to transition tasks to Done.',
    );
  }
}

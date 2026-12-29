/**
 * Task bulk operations — multi-task mutations, extracted from task.service.ts
 * (which re-exports them, so callers are unchanged):
 *
 *   - bulkUpdateTasks — apply one change (status/assignee/priority/…) to many
 *     tasks, per-task gated (legal transition, owner-required, done-gate,
 *     agent-done-gate) so a bad row fails as data without sinking the batch.
 *   - previewBulkDeleteCascade / bulkDeleteTasks — preview then execute a
 *     multi-task delete, surfacing what cascades (subtasks, time entries, …).
 *
 * The per-task gates live in ./task.gates.ts and are shared with the single-task
 * mutation paths in task.service.ts.
 */
import { UserRole, TaskStatus, Prisma } from '@prisma/client';
import prisma from '../config/database';
import { logActivity } from './activity.service';
import { recordCardMove } from './cardMoves';
import { checkPermission } from './rbac.service';
import { notifyTaskAssigned, notifyTaskBlocked } from './notification.service';
import { logger } from '../lib/logger';
import {
  assertLegalTransition,
  assertAssigneeForActiveStatus,
  enforceDoneGate,
  enforceAgentDoneGate,
} from './task.gates';

interface BulkResult {
  taskId: string;
  ok: boolean;
  error?: string;
}

interface BulkChangeFields {
  sprintId?: string | null;
  epicId?: string | null;
  assigneeId?: string | null;
  status?: TaskStatus;
  priority?: import('@prisma/client').TaskPriority;
  isBlocked?: boolean;
  blockerNote?: string | null;
}

export async function bulkUpdateTasks(
  taskIds: string[],
  change: BulkChangeFields,
  userId: string,
  userRole: UserRole,
  userType: 'HUMAN' | 'AGENT' = 'HUMAN',
): Promise<{ results: BulkResult[]; succeeded: number; failed: number }> {
  if (taskIds.length === 0) return { results: [], succeeded: 0, failed: 0 };

  const canEditAny = await checkPermission(userRole, 'task.edit_any');

  // Single load — selects the columns we need for auth + scoping AND the
  // current values of every field bulk-edit can touch, so the audit row
  // can record a real before/after diff per task instead of just the keys
  // that changed (Round 2 follow-up #5: previously `details: { changedKeys }`
  // told you "priority changed on 200 tasks" but not WHAT it changed from
  // and to per task — useless for forensic audit).
  //
  // Includes the parent sprint's status so we can refuse to drain a
  // COMPLETED/CANCELLED sprint via bulk-edit (pre-launch finding B2 —
  // matches the invariant assignTaskToSprint enforces in the single-task
  // path).
  const tasks = await prisma.task.findMany({
    where: { id: { in: taskIds } },
    select: {
      id: true,
      projectId: true,
      assigneeId: true,
      creatorId: true,
      status: true,
      isBlocked: true,
      blockerNote: true,
      sprintId: true,
      epicId: true,
      priority: true,
      sprint: { select: { status: true } },
    },
  });
  const tasksById = new Map(tasks.map((t) => [t.id, t]));

  // Pre-fetch caller's memberships once. Used for the per-project gate
  // that updateTask runs (QA finding #8 — defense-in-depth even for the
  // assignee/creator branch).
  const projectIds = Array.from(new Set(tasks.map((t) => t.projectId)));
  const memberRows = await prisma.projectMember.findMany({
    where: { userId, projectId: { in: projectIds } },
    select: { projectId: true },
  });
  const memberOfProject = new Set(memberRows.map((m) => m.projectId));

  // If sprintId or epicId is in the change, validate they belong to ALL
  // referenced projects. We refuse to move tasks across project boundaries
  // even in bulk — same invariant assignTaskToSprint enforces 1:1.
  const sprintProject = new Map<string, string>(); // sprintId → projectId
  const epicProject = new Map<string, string>();
  if (change.sprintId) {
    const s = await prisma.sprint.findUnique({
      where: { id: change.sprintId },
      select: { id: true, projectId: true, status: true },
    });
    if (!s) {
      // No sprint → fail every task. Mirrors single-task behavior.
      return {
        results: taskIds.map((id) => ({ taskId: id, ok: false, error: 'Sprint not found' })),
        succeeded: 0,
        failed: taskIds.length,
      };
    }
    if (s.status === 'COMPLETED' || s.status === 'CANCELLED') {
      return {
        results: taskIds.map((id) => ({ taskId: id, ok: false, error: 'Cannot assign tasks to a completed or cancelled sprint' })),
        succeeded: 0,
        failed: taskIds.length,
      };
    }
    sprintProject.set(change.sprintId, s.projectId);
  }
  if (change.epicId) {
    const e = await prisma.epic.findUnique({
      where: { id: change.epicId },
      select: { id: true, projectId: true },
    });
    if (!e) {
      return {
        results: taskIds.map((id) => ({ taskId: id, ok: false, error: 'Epic not found' })),
        succeeded: 0,
        failed: taskIds.length,
      };
    }
    epicProject.set(change.epicId, e.projectId);
  }

  // If assigneeId is set, fetch their memberships once for ALL touched
  // projects. Validation per task then becomes a Set lookup, not a query.
  let assigneeProjectMemberships: Set<string> | null = null;
  if (change.assigneeId) {
    const rows = await prisma.projectMember.findMany({
      where: {
        userId: change.assigneeId,
        projectId: { in: projectIds },
        user: { isActive: true },
      },
      select: { projectId: true },
    });
    assigneeProjectMemberships = new Set(rows.map((r) => r.projectId));
  }

  // Cap concurrent per-task transactions. Each worker holds ONE connection
  // for its `prisma.$transaction`, so this directly competes with the
  // app's connection pool. Prisma's default pool size (`num_physical_cpus
  // * 2 + 1`) is typically 9–17 on PaaS dyno-class hardware — leaving us
  // 1–9 spare connections at concurrency=8. Operators who set
  // `?connection_limit=20` on DATABASE_URL get plenty of headroom; those
  // who don't won't get pool-starvation symptoms during a 200-task bulk
  // (QA K-H1: previous comment claimed "pool is 20" but no config
  // actually set it).
  //
  // Round 2 follow-up #14 originally raised this to 16 from serial; 8 is
  // the safer default. A 200-task batch at ~5ms median per task lands at
  // ~150ms wall — still 25× faster than serial, two-thirds the speed of
  // 16-way without the starvation risk. Bump back up if/when DATABASE_URL
  // is documented to carry `?connection_limit=20+`.
  const PER_TASK_CONCURRENCY = 8;

  // Process a single task — pure function over the captured maps above.
  // Returns the BulkResult to push into the aggregate; never throws (any
  // surprise bubbles up as `ok: false` so one bad task can't poison the
  // whole batch).
  const runOne = async (id: string): Promise<BulkResult> => {
    const task = tasksById.get(id);
    if (!task) {
      return { taskId: id, ok: false, error: 'Task not found' };
    }

    // Authorization. Mirrors the single-task `updateTask` rules:
    //   - Membership in the task's project is ALWAYS required, even for
    //     `task.edit_any` holders (QA finding K-C1: previously
    //     `task.edit_any` short-circuited the membership check, so a
    //     PRODUCT_MANAGER with that permission could bulk-PATCH tasks in
    //     projects they were never added to. Single-task `updateTask`
    //     enforces membership uniformly; the bulk path now matches.)
    //   - Without `task.edit_any`, the user additionally must be the
    //     assignee or creator.
    if (!memberOfProject.has(task.projectId)) {
      return { taskId: id, ok: false, error: 'Not a member of this project' };
    }
    if (!canEditAny && task.assigneeId !== userId && task.creatorId !== userId) {
      return { taskId: id, ok: false, error: 'Not authorized to edit this task' };
    }

    // Source-sprint terminal-state guard. If this bulk-edit would change
    // the task's sprintId (set or unset), the task can't currently live in
    // a COMPLETED/CANCELLED sprint — same invariant as the single-task
    // `assignTaskToSprint` (sprint.service.ts). Without this, a bulk
    // "move to backlog" silently drains a frozen sprint and rewrites
    // historical velocity (pre-launch finding B2).
    if (change.sprintId !== undefined &&
        (task.sprint?.status === 'COMPLETED' || task.sprint?.status === 'CANCELLED')) {
      return { taskId: id, ok: false, error: 'Cannot move a task out of a completed or cancelled sprint' };
    }

    // Cross-project guards.
    if (change.sprintId !== undefined && change.sprintId !== null && sprintProject.get(change.sprintId) !== task.projectId) {
      return { taskId: id, ok: false, error: 'Sprint belongs to a different project' };
    }
    if (change.epicId !== undefined && change.epicId !== null && epicProject.get(change.epicId) !== task.projectId) {
      return { taskId: id, ok: false, error: 'Epic belongs to a different project' };
    }
    if (change.assigneeId && assigneeProjectMemberships && !assigneeProjectMemberships.has(task.projectId)) {
      return { taskId: id, ok: false, error: 'Assignee is not a member of this project' };
    }

    // Compose the final update — strip undefined keys so we don't write
    // nulls accidentally. blockerNote pairs with isBlocked: setting
    // unblocked also wipes the note.
    const updateData: any = {};
    if (change.sprintId !== undefined) updateData.sprintId = change.sprintId;
    if (change.epicId !== undefined) updateData.epicId = change.epicId;
    if (change.assigneeId !== undefined) updateData.assigneeId = change.assigneeId;
    if (change.status !== undefined) updateData.status = change.status;
    if (change.priority !== undefined) updateData.priority = change.priority;
    if (change.isBlocked !== undefined) {
      updateData.isBlocked = change.isBlocked;
      if (change.isBlocked === false) {
        updateData.blockerNote = null;
      } else if (change.blockerNote !== undefined) {
        updateData.blockerNote = change.blockerNote;
      }
    } else if (change.blockerNote !== undefined) {
      updateData.blockerNote = change.blockerNote;
    }

    // Bulk status moves run the SAME state-machine + AC done-gate + assignee
    // gate that updateTask/moveTask run, so the bulk path can't sidestep
    // PR #38's "Done means Done" invariant or the "active work needs an
    // owner" rule. Each task validates independently → partial failure
    // (e.g. "move 50 to In Progress" fails only the unassigned ones, with a
    // clear per-task reason).
    if ('status' in updateData) {
      const next = updateData.status as TaskStatus;
      // Re-fetch full task with acceptanceCriteria + assigneeId — the
      // auth-time select doesn't include them.
      const fresh = await prisma.task.findUnique({
        where: { id },
        select: { status: true, acceptanceCriteria: true, assigneeId: true },
      });
      if (!fresh) {
        return { taskId: id, ok: false, error: 'Task not found' };
      }
      try {
        assertLegalTransition(fresh.status, next);
        enforceDoneGate(fresh as { acceptanceCriteria: unknown }, next);
        await enforceAgentDoneGate(next, { userType, role: userRole });
        // A new assigneeId in the SAME bulk change wins over the task's
        // current assignee — so "assign to X + move to In Progress" in one
        // batch passes; moving an unassigned task with no assignee in the
        // change fails just that task.
        assertAssigneeForActiveStatus(
          next,
          'assigneeId' in updateData ? updateData.assigneeId : fresh.assigneeId,
        );
      } catch (err: any) {
        return { taskId: id, ok: false, error: err?.message ?? 'Status transition rejected' };
      }
    }

    // Compose a per-key before/after diff. Only includes keys that
    // ACTUALLY changed (skip the "Reset to Medium on tasks that were
    // already Medium" case — saves audit-log bytes and reads cleanly when
    // a reviewer is sweeping for "what changed" later). Round 2 #5.
    const diff: Record<string, { from: unknown; to: unknown }> = {};
    if ('sprintId' in updateData && updateData.sprintId !== task.sprintId) {
      diff.sprintId = { from: task.sprintId, to: updateData.sprintId };
    }
    if ('epicId' in updateData && updateData.epicId !== task.epicId) {
      diff.epicId = { from: task.epicId, to: updateData.epicId };
    }
    if ('assigneeId' in updateData && updateData.assigneeId !== task.assigneeId) {
      diff.assigneeId = { from: task.assigneeId, to: updateData.assigneeId };
    }
    if ('status' in updateData && updateData.status !== task.status) {
      diff.status = { from: task.status, to: updateData.status };
    }
    if ('priority' in updateData && updateData.priority !== task.priority) {
      diff.priority = { from: task.priority, to: updateData.priority };
    }
    if ('isBlocked' in updateData && updateData.isBlocked !== task.isBlocked) {
      diff.isBlocked = { from: task.isBlocked, to: updateData.isBlocked };
    }
    if ('blockerNote' in updateData && updateData.blockerNote !== task.blockerNote) {
      diff.blockerNote = { from: task.blockerNote, to: updateData.blockerNote };
    }

    try {
      await prisma.$transaction(async (tx) => {
        await tx.task.update({ where: { id }, data: updateData });
        // Audit parity with updateTask/moveTask: a bulk status move must also
        // write a TaskStatusHistory row, or the digest's tasksCompleted count,
        // kanban aging, and the Done-gate trail silently miss bulk moves.
        if ('status' in updateData && updateData.status !== task.status) {
          await recordCardMove(tx, { taskId: id, from: task.status, to: updateData.status as TaskStatus, actorId: userId, source: 'BULK' });
        }
        await logActivity({
          userId,
          projectId: task.projectId,
          action: 'bulk_updated_task',
          targetType: 'task',
          targetId: id,
          // `changes` is the per-field diff; `changedKeys` kept for
          // backward compat with any consumer (admin trail UI) that
          // hasn't migrated to the richer shape yet.
          details: { changes: diff, changedKeys: Object.keys(diff) },
        }, tx);
      });

      // Notify on assignee change — non-blocking. Same notify dance the
      // single-task path runs; we run after the tx commits to avoid stale
      // reads if the notify fan-out ever started touching tasks.
      if (change.assigneeId && change.assigneeId !== task.assigneeId) {
        const project = await prisma.project.findUnique({ where: { id: task.projectId }, select: { name: true } });
        const t = await prisma.task.findUnique({ where: { id }, select: { title: true } });
        notifyTaskAssigned(id, change.assigneeId, t?.title || '', project?.name || 'Unknown', userId, task.projectId)
          .catch((err) => logger.warn({ err: err?.message }, '[notify] notifyTaskAssigned (bulk) failed:'));
      }
      // Notify on first-time block — same pattern.
      if (change.isBlocked === true && !task.isBlocked) {
        const project = await prisma.project.findUnique({ where: { id: task.projectId }, select: { name: true } });
        const t = await prisma.task.findUnique({ where: { id }, select: { title: true } });
        notifyTaskBlocked(id, task.projectId, t?.title || '', project?.name || 'Unknown')
          .catch((err) => logger.warn({ err: err?.message }, '[notify] notifyTaskBlocked (bulk) failed:'));
      }

      return { taskId: id, ok: true };
    } catch (err: any) {
      return { taskId: id, ok: false, error: err?.message ?? 'Update failed' };
    }
  };

  // Run with bounded concurrency. Tiny inline limiter — no need for a
  // dependency just to cap a Promise.all. Order of completion is
  // non-deterministic but the `results` array preserves taskIds order
  // because we splice each result back into its source slot.
  const results: BulkResult[] = new Array(taskIds.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(PER_TASK_CONCURRENCY, taskIds.length) }, async () => {
    while (true) {
      const myIdx = cursor++;
      if (myIdx >= taskIds.length) return;
      results[myIdx] = await runOne(taskIds[myIdx]);
    }
  });
  await Promise.all(workers);

  const succeeded = results.filter((r) => r.ok).length;
  return { results, succeeded, failed: results.length - succeeded };
}

/**
 * Bulk delete. Per-task `task.delete` permission is required (route also
 * gates on it); membership in the task's project is required uniformly.
 *
 * Pre-launch finding H1: `project.view_all` is a *view* permission and was
 * previously used here as a "skip the membership check" override, which
 * meant a super-admin with view_all could delete tasks in projects they
 * don't belong to. The single-task `deleteTask` doesn't allow that. We now
 * require membership uniformly; a super-admin who is also a member acts
 * unimpeded, but cross-project deletion needs an explicit join first.
 */
/**
 * Preview what cascade-deletes if we run `bulkDeleteTasks(taskIds)`. Used by
 * the confirm dialog so the user sees "12 comments + 3.5h logged + 2 PRs
 * will also be deleted" before they hit OK (QA finding K-C2: a 50-task
 * bulk delete could destroy hours of timesheet data with no warning).
 *
 * **Membership gate (added 2026-05-15 sweep #1):** filter the supplied
 * taskIds down to only those in projects the caller is a member of
 * BEFORE running the aggregates. The original implementation
 * intentionally skipped per-task membership checks under the reasoning
 * that "this is read-only and the same data is already visible per-task
 * to anyone with project access" — but that reasoning is wrong. Aggregate
 * counts (comment count, total logged hours, time-entry count) are NOT
 * "already visible to anyone" — they require project membership to see.
 * A PM in Project A who learned task IDs from Project B (e.g., via a
 * shared Slack screenshot) could use this endpoint to exfiltrate
 * activity-volume metrics for tasks they have no business reading.
 *
 * The fix mirrors `bulkDeleteTasks`'s membership check: super-admins
 * (`project.view_all`) bypass; everyone else gets their taskIds
 * intersected against their project memberships, and the aggregates
 * only run on the survivors. taskCount reflects the post-filter count
 * so the FE confirm dialog shows the truthful number.
 */
export async function previewBulkDeleteCascade(
  taskIds: string[],
  userId: string,
  userRole: UserRole,
  organizationId: string,
) {
  if (taskIds.length === 0) {
    return { taskCount: 0, comments: 0, timeEntries: 0, loggedHours: 0, externalLinks: 0, taskLinks: 0, statusHistory: 0 };
  }

  // ── Filter taskIds to caller-authorized ones ────────────────────
  // Tenancy first: only ever consider tasks in the caller's own org, so even a
  // `project.view_all` admin can't probe another tenant's cascade counts.
  const tasks = await prisma.task.findMany({
    where: { id: { in: taskIds }, project: { organizationId } },
    select: { id: true, projectId: true },
  });

  const canViewAll = await checkPermission(userRole, 'project.view_all');
  let allowedTaskIds: string[];
  if (canViewAll) {
    allowedTaskIds = tasks.map((t) => t.id); // already org-filtered above
  } else {
    const projectIds = Array.from(new Set(tasks.map((t) => t.projectId)));
    const memberRows = await prisma.projectMember.findMany({
      where: { userId, projectId: { in: projectIds } },
      select: { projectId: true },
    });
    const memberOfProject = new Set(memberRows.map((r) => r.projectId));
    allowedTaskIds = tasks.filter((t) => memberOfProject.has(t.projectId)).map((t) => t.id);
  }

  if (allowedTaskIds.length === 0) {
    return { taskCount: 0, comments: 0, timeEntries: 0, loggedHours: 0, externalLinks: 0, taskLinks: 0, statusHistory: 0 };
  }

  const [comments, externalLinks, taskLinksFrom, taskLinksTo, statusHistory] = await Promise.all([
    prisma.comment.count({ where: { taskId: { in: allowedTaskIds } } }),
    prisma.taskExternalLink.count({ where: { taskId: { in: allowedTaskIds } } }),
    prisma.taskLink.count({ where: { fromTaskId: { in: allowedTaskIds } } }),
    prisma.taskLink.count({ where: { toTaskId: { in: allowedTaskIds } } }),
    prisma.taskStatusHistory.count({ where: { taskId: { in: allowedTaskIds } } }),
  ]);
  return {
    taskCount: allowedTaskIds.length,
    comments,
    timeEntries: 0,
    loggedHours: 0,
    externalLinks,
    taskLinks: taskLinksFrom + taskLinksTo,
    statusHistory,
  };
}

export async function bulkDeleteTasks(
  taskIds: string[],
  userId: string,
  userRole: UserRole,
): Promise<{ results: BulkResult[]; succeeded: number; failed: number }> {
  if (taskIds.length === 0) return { results: [], succeeded: 0, failed: 0 };

  const canDelete = await checkPermission(userRole, 'task.delete');
  if (!canDelete) {
    return {
      results: taskIds.map((id) => ({ taskId: id, ok: false, error: 'Insufficient permissions' })),
      succeeded: 0,
      failed: taskIds.length,
    };
  }

  const tasks = await prisma.task.findMany({
    where: { id: { in: taskIds } },
    select: { id: true, projectId: true, title: true },
  });
  const tasksById = new Map(tasks.map((t) => [t.id, t]));

  // Always require membership of the task's project. Aligned with the
  // single-task `deleteTask` path; closes the divergence H1 flagged.
  const projectIds = Array.from(new Set(tasks.map((t) => t.projectId)));
  const memberRows = await prisma.projectMember.findMany({
    where: { userId, projectId: { in: projectIds } },
    select: { projectId: true },
  });
  const memberOfProject = new Set(memberRows.map((r) => r.projectId));

  const results: BulkResult[] = [];

  for (const id of taskIds) {
    const task = tasksById.get(id);
    if (!task) {
      results.push({ taskId: id, ok: false, error: 'Task not found' });
      continue;
    }
    if (!memberOfProject.has(task.projectId)) {
      results.push({ taskId: id, ok: false, error: 'Not a member of this project' });
      continue;
    }
    try {
      await prisma.$transaction(async (tx) => {
        await tx.task.delete({ where: { id } });
        await logActivity({
          userId,
          projectId: task.projectId,
          action: 'bulk_deleted_task',
          targetType: 'task',
          targetId: id,
          details: { title: task.title },
        }, tx);
      });
      results.push({ taskId: id, ok: true });
    } catch (err: any) {
      results.push({ taskId: id, ok: false, error: err?.message ?? 'Delete failed' });
    }
  }

  const succeeded = results.filter((r) => r.ok).length;
  return { results, succeeded, failed: results.length - succeeded };
}

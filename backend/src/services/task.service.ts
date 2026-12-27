import { UserRole, TaskStatus, RunStatus, Prisma } from '@prisma/client';
import prisma from '../config/database';
import { NotFoundError, ForbiddenError, ValidationError, ConflictError } from '../utils/errors';
import { logActivity } from './activity.service';
import { recordAutonomyGrant } from './autonomyGrant.service';
import {
  notifyTaskAssigned,
  notifyTaskBlocked,
  notifyReviewRequested,
  notifyReviewDecided,
  notifyTaskDeleted,
  notifyTaskPriorityChanged,
  notifyTaskDueDateChanged,
  notifyTaskNudge,
  notifyTaskSubscribersOfEdit,
  notifyTaskCompletionEncouragement,
} from './notification.service';
import {
  subscribeToTask,
  getSubscriberIdsForNotify,
} from './taskSubscription.service';
import { checkPermission, canViewProjectInternal } from './rbac.service';
import { validateValuesForProject } from './customField.service';
// Status gates extracted to ./task.gates.ts — imported for internal use here,
// and re-exported below so existing task.service importers are unchanged.
import {
  assertLegalTransition,
  assertAssigneeForActiveStatus,
  enforceDoneGate,
  enforceAgentDoneGate,
} from './task.gates';
import {
  viewerCanSeeAgents,
  EXCLUDE_AGENT_ASSIGNED_TASKS,
  maskAgentActor,
} from '../lib/agentVisibility';
import { logger } from '../lib/logger';

async function ensureAssignableProjectMember(client: any, projectId: string, assigneeId?: string | null) {
  if (!assigneeId) return;

  const membership = await client.projectMember.findFirst({
    where: {
      projectId,
      userId: assigneeId,
      user: { isActive: true },
    },
    select: { id: true },
  });

  if (!membership) {
    throw new ValidationError('Assignee must be an active member of this project');
  }
}

/**
 * Skill routing cross-tenant guard: a task may only be routed to a skill in its
 * own project's organization. Null/undefined clears routing (always allowed).
 */
async function ensureSkillInProjectOrg(client: any, projectId: string, skillId?: string | null) {
  if (!skillId) return;
  const project = await client.project.findUnique({ where: { id: projectId }, select: { organizationId: true } });
  const skill = await client.agentSkill.findUnique({ where: { id: skillId }, select: { organizationId: true } });
  if (!skill || !project || skill.organizationId !== project.organizationId) {
    throw new ValidationError('Skill does not belong to this project\'s organization');
  }
}

// ─── Status gates ─────────────────────────────────────────────────────────
// Extracted to ./task.gates.ts (status state machine, assignee/done/agent
// gates). Re-exported here so existing importers of task.service are unchanged.
export {
  assertLegalTransition,
  assertAssigneeForActiveStatus,
  enforceDoneGate,
  enforceAgentDoneGate,
} from './task.gates';

// ─── Task reads ───────────────────────────────────────────────────────────
// Extracted to ./task.queries.ts (listTasks, getTask, buildTaskWhere, column
// rollups). Re-exported so existing task.service importers are unchanged.
export { listTasks, countTasksByStatus, listTaskIds, getTask } from './task.queries';
export async function createTask(
  projectId: string,
  data: any,
  creatorId: string,
  creatorRole: UserRole,
) {
  // Client-request constraints (PR A — client kanban quick-add). When the
  // actor is a CLIENT, every shape the request could take is rewritten
  // to the safe shape before we touch the DB:
  //   - clientRequested forced true (this IS a client request)
  //   - clientVisible forced true (a client can't create work they can't see)
  //   - status forced BACKLOG (team triages from there; no skipping to IN_PROGRESS)
  //   - assigneeId stripped (clients don't assign engineers to themselves)
  //   - sprintId / epicId stripped (planning fields the team owns)
  //   - taskType normalised to FEATURE unless explicitly BUG
  //     (CHORE / SPIKE are internal-flow labels)
  // Internal users still get the canonical create path; they may pass
  // clientRequested=true if they're submitting on a client's behalf,
  // but they can't fake a client-creator (creatorId comes from the
  // session, not the body).
  const isClientActor = creatorRole === UserRole.CLIENT;
  const isClientRequest = isClientActor || !!data.clientRequested;

  const effectiveStatus: TaskStatus = isClientActor
    ? TaskStatus.BACKLOG
    : (data.status as TaskStatus | undefined) || TaskStatus.BACKLOG;
  const effectiveClientVisible = isClientActor ? true : !!data.clientVisible;
  // Governance fields a client must not choose: autonomy (how much an agent may
  // do unattended) and priority are internal decisions — force the safe default
  // for a CLIENT actor so a client-submitted request can't pre-set EXECUTE or a
  // P0. clientRequested provenance is preserved separately.
  const effectiveAutonomyMode = isClientActor ? 'EXECUTE_WITH_APPROVAL' : (data.autonomyMode || 'EXECUTE_WITH_APPROVAL');
  const effectivePriority = isClientActor ? 'P2' : (data.priority || 'P2');
  const effectiveAssigneeId = isClientActor ? null : (data.assigneeId || null);
  // Dual ownership: clients don't set a driver (an internal accountability role).
  const effectiveDriverId = isClientActor ? null : (data.driverId || null);
  const effectiveSprintId = isClientActor ? null : (data.sprintId || null);
  const effectiveEpicId = isClientActor ? null : (data.epicId || null);
  // Clients don't pick milestones — that's a project-management decision.
  const effectiveMilestoneId = isClientActor ? null : (data.milestoneId || null);
  // Clients can flag a bug, but other types are internal vocabulary.
  const effectiveTaskType = isClientActor
    ? (data.taskType === 'BUG' ? 'BUG' : 'FEATURE')
    : (data.taskType || 'FEATURE');

  // Atomic task creation with auto-increment task number. Custom-field
  // validation runs inside the transaction (QA finding #38) so a concurrent
  // delete of a field definition can't slip values past the schema.
  // Counter increments only land on commit, so no taskCounter burn.
  const task = await prisma.$transaction(async (tx) => {
    const customFieldValues = await validateValuesForProject(projectId, data.customFields, tx);

    await ensureAssignableProjectMember(tx, projectId, effectiveAssigneeId);
    // The driver must likewise be a member of the task's project.
    await ensureAssignableProjectMember(tx, projectId, effectiveDriverId);
    // A routed skill must belong to this project's organization.
    await ensureSkillInProjectOrg(tx, projectId, isClientActor ? null : (data.skillId || null));

    // Verify the productId (if any) belongs to this project. Without
    // this guard, a hand-crafted body could link a task into a product
    // from a different project. We accept null/undefined as "no product
    // scoping" — that's the common case for cross-cutting work.
    if (data.productId) {
      const product = await tx.product.findUnique({
        where: { id: data.productId },
        select: { projectId: true },
      });
      if (!product || product.projectId !== projectId) {
        throw new ValidationError('Product does not belong to this project');
      }
    }

    // Same cross-project guard for milestoneId — a hand-crafted body
    // could try to point a task at a milestone in another project.
    if (effectiveMilestoneId) {
      const milestone = await tx.milestone.findUnique({
        where: { id: effectiveMilestoneId },
        select: { projectId: true },
      });
      if (!milestone || milestone.projectId !== projectId) {
        throw new ValidationError('Milestone does not belong to this project');
      }
    }

    const project = await tx.project.update({
      where: { id: projectId },
      data: { taskCounter: { increment: 1 } },
      select: { taskCounter: true, slug: true },
    });

    // Compute next sortOrder for this project + status
    const maxOrder = await tx.task.aggregate({
      where: { projectId, status: effectiveStatus },
      _max: { sortOrder: true },
    });

    return tx.task.create({
      data: {
        projectId,
        taskNumber: project.taskCounter,
        title: data.title,
        description: data.description || null,
        taskType: effectiveTaskType,
        status: effectiveStatus,
        priority: effectivePriority,
        // Per-task agent trust level (runtime-enforced). Falls back to the safe
        // default so older/client callers that never send it still get a value.
        autonomyMode: effectiveAutonomyMode,
        storyPoints: isClientActor ? null : (data.storyPoints || null),
        sprintId: effectiveSprintId,
        epicId: effectiveEpicId,
        milestoneId: effectiveMilestoneId,
        productId: data.productId ?? null,
        assigneeId: effectiveAssigneeId,
        driverId: effectiveDriverId,
        skillId: isClientActor ? null : (data.skillId || null),
        creatorId,
        dueDate: data.dueDate ? new Date(data.dueDate) : null,
        labels: data.labels || [],
        subtasks: isClientActor ? [] : (data.subtasks || []),
        // Accept AC on create so the new-task form can collect them in one
        // step. The Done-gate uses `acceptanceCriteria` to decide whether
        // a transition to DONE is legal — populating it on create simply
        // means the gate is "real" from day one rather than only after a
        // separate update call. (Team feedback #4.)
        acceptanceCriteria: isClientActor ? [] : (data.acceptanceCriteria || []),
        customFields: customFieldValues as Prisma.InputJsonValue,
        clientVisible: effectiveClientVisible,
        clientRequested: isClientRequest,
        sortOrder: (maxOrder._max.sortOrder || 0) + 1,
      },
      include: {
        // 2026-05-22 product owner policy: include userType so the FE can mask
      // agent identities for CLIENT viewers (show "Internal team"
      // instead of e.g. Manjari). Backwards-compat — additive field.
      assignee: { select: { id: true, name: true, userType: true } },
      driver: { select: { id: true, name: true, userType: true } },
        creator: { select: { id: true, name: true, role: true } },
        project: { select: { slug: true } },
        sprint: { select: { id: true, name: true } },
        epic: { select: { id: true, title: true, color: true } },
        product: { select: { id: true, name: true, slug: true, color: true, icon: true } },
      },
    });
  });

  await logActivity({
    userId: creatorId,
    projectId,
    action: isClientRequest ? 'submitted_client_request' : 'created_task',
    targetType: 'task',
    targetId: task.id,
    details: { title: task.title, taskNumber: task.taskNumber, clientRequested: isClientRequest },
  });

  // Autonomy-grant audit: the initial grant (fromMode null) — so a task's
  // autonomy history starts from creation, not the first later change.
  await recordAutonomyGrant({
    taskId: task.id,
    toMode: effectiveAutonomyMode as any,
    fromMode: null,
    changedById: creatorId,
  }).catch(() => undefined);

  // ── Auto-subscribe creator + assignee (CC feature PR 2026-05-20) ─
  //
  // Creator obviously cares about their task. Assignee (when set
  // on creation) is the owner of the work — they need every signal
  // about it. Both rows are idempotent; calling subscribeToTask
  // twice with the same key is a no-op.
  //
  // Fire-and-forget: subscription failures shouldn't fail task
  // creation (the user has the task; missing a row on a follow
  // table is recoverable).
  subscribeToTask(task.id, creatorId, 'AUTO_CREATOR')
    .catch((err) => logger.warn({ err: err?.message }, '[subscribe] AUTO_CREATOR failed:'));
  if (task.assigneeId) {
    subscribeToTask(task.id, task.assigneeId, 'AUTO_ASSIGNEE')
      .catch((err) => logger.warn({ err: err?.message }, '[subscribe] AUTO_ASSIGNEE failed:'));
  }

  return task;
}

export async function updateTask(
  taskId: string,
  data: any,
  userId: string,
  userRole: UserRole,
  userType: 'HUMAN' | 'AGENT' = 'HUMAN',
  // 2026-05-15 optimistic-locking audit. When the caller has the
  // task's last-known `updatedAt` (which they got back from a
  // previous GET), pass it here as an ISO string. The service
  // refuses the write if the server's `updatedAt` no longer
  // matches — i.e. someone else's edit landed between the caller's
  // read and write, and a silent overwrite would lose their data.
  //
  // OPT-IN: callers that don't pass this preserve pre-fix
  // behavior (last-write-wins). Once the FE migrates to send the
  // field on every PUT, this becomes the default protection.
  expectedUpdatedAt?: string,
) {
  const existing = await prisma.task.findUnique({ where: { id: taskId } });
  if (!existing) throw new NotFoundError('Task');

  // Early conflict detection — cheap, fail-fast before we run the
  // full permission + validation chain only to reject at the
  // update. Surfaces the server's current `updatedAt` in the error
  // message so the FE can re-fetch and show the user what changed.
  if (expectedUpdatedAt && existing.updatedAt.toISOString() !== expectedUpdatedAt) {
    throw new ConflictError(
      `This task was edited by someone else. Refresh and reapply your changes. (server updatedAt: ${existing.updatedAt.toISOString()})`,
    );
  }

  const canEditAnyTask = await checkPermission(userRole, 'task.edit_any');

  if (!canEditAnyTask && existing.assigneeId !== userId && existing.creatorId !== userId) {
    throw new ForbiddenError('You can only edit tasks you created or are assigned to');
  }

  // Re-verify the actor is still a member of the task's project. Without
  // this, a user removed from a project can keep editing tasks they were
  // previously assigned to (QA finding #8) — taskAccess middleware no
  // longer covers it once the assignee link survives the membership purge.
  if (!canEditAnyTask) {
    const membership = await prisma.projectMember.findUnique({
      where: { userId_projectId: { userId, projectId: existing.projectId } },
      select: { id: true },
    });
    if (!membership) {
      throw new ForbiddenError('Not a member of this project');
    }
  }

  // Trust boundary: an AGENT actor may not raise or reroute its OWN task's
  // autonomy or skill — that would let an agent grant itself more freedom than
  // a human gave it, defeating the whole point of the autonomy gate (mirrors
  // enforceAgentDoneGate for status). Changing to the SAME value is a harmless
  // no-op and allowed.
  if (userType === 'AGENT') {
    if (data.autonomyMode !== undefined && data.autonomyMode !== existing.autonomyMode) {
      throw new ForbiddenError('An agent cannot change a task\'s autonomy mode — a human must set it.');
    }
    if (data.skillId !== undefined && data.skillId !== existing.skillId) {
      throw new ForbiddenError('An agent cannot change a task\'s skill routing — a human must set it.');
    }
  }

  if (data.assigneeId !== undefined) {
    await ensureAssignableProjectMember(prisma, existing.projectId, data.assigneeId);
  }

  // Dual ownership: a reassigned driver must be a member of this project
  // (null clears the driver, which is always allowed).
  if (data.driverId !== undefined) {
    await ensureAssignableProjectMember(prisma, existing.projectId, data.driverId);
  }

  // Skill routing: a reassigned skill must belong to this project's org.
  if (data.skillId !== undefined) {
    await ensureSkillInProjectOrg(prisma, existing.projectId, data.skillId);
  }

  // Product re-scoping. Verify the new product belongs to the same
  // project before persisting; null/undefined are valid ("unscope this
  // task from any product").
  if (data.productId !== undefined && data.productId !== null) {
    const product = await prisma.product.findUnique({
      where: { id: data.productId },
      select: { projectId: true },
    });
    if (!product || product.projectId !== existing.projectId) {
      throw new ValidationError('Product does not belong to this project');
    }
  }

  // Milestone re-scoping — same cross-project guard as productId. NULL
  // is valid ("unscope this task from any milestone"); a UUID must
  // point to a milestone in this task's project.
  if (data.milestoneId !== undefined && data.milestoneId !== null) {
    const milestone = await prisma.milestone.findUnique({
      where: { id: data.milestoneId },
      select: { projectId: true },
    });
    if (!milestone || milestone.projectId !== existing.projectId) {
      throw new ValidationError('Milestone does not belong to this project');
    }
  }

  // Status flips through the form path (PUT /tasks/:id) used to bypass the
  // state machine and the AC done-gate (QA finding #7). Apply the same
  // checks `moveTask` runs so the gate can't be sidestepped from a different
  // endpoint.
  if (data.status !== undefined && data.status !== existing.status) {
    // A status change is a board move — gate it on task.move_status, so PUT
    // can't be used to sidestep the RBAC that moveTask enforces (harmless under
    // the default matrix where editors also move, but correct as a policy surface).
    if (!(await checkPermission(userRole, 'task.move_status'))) {
      throw new ForbiddenError('You do not have permission to change task status.');
    }
    assertLegalTransition(existing.status, data.status);
    enforceDoneGate(existing, data.status);
    await enforceAgentDoneGate(data.status, { userType, role: userRole });
    // Active statuses need an owner. A new assigneeId in this same save wins
    // over the task's current one (assign + advance in one edit is fine).
    assertAssigneeForActiveStatus(
      data.status,
      'assigneeId' in data ? data.assigneeId : existing.assigneeId,
    );
  }

  const updateData: any = { ...data };
  if (data.dueDate !== undefined) updateData.dueDate = data.dueDate ? new Date(data.dueDate) : null;
  // Custom-field values get validated against the project's current
  // definitions before they're persisted. We replace the whole map (not
  // merge) so the FE can send the authoritative state — and required
  // fields are enforced even when the caller forgets one.
  if (data.customFields !== undefined) {
    updateData.customFields = await validateValuesForProject(existing.projectId, data.customFields);
  }

  // ── The actual write ────────────────────────────────────────────
  //
  // Two paths:
  //
  //   1. expectedUpdatedAt provided → use updateMany with a
  //      compound where clause that includes `updatedAt`. If
  //      someone else's write landed between our early-exit check
  //      above and this point, the where clause matches 0 rows
  //      and we surface a Conflict. Prisma's plain `update` only
  //      accepts unique fields in the where clause and doesn't
  //      surface a count, so updateMany is the right primitive
  //      here even though it forces a follow-up findUnique to
  //      get the includes.
  //
  //   2. expectedUpdatedAt NOT provided → plain update, last-write-
  //      wins. Backwards compat. Once the FE migrates to send the
  //      field on every PUT this branch becomes dead code.
  //
  // The double check (early exit + write-time compound where)
  // closes the race window completely — between the early check
  // and the write there's no way to slip in another mutation that
  // we'd miss.
  // 2026-05-23 audit fix: bug #3 — status-history hole. Previously the
  // updateTask path mutated `status` without writing a TaskStatusHistory
  // row, leaving the audit trail with holes for any form-driven status
  // change (the kanban-drag moveTask path correctly wrote history). The
  // aging-dot calculation and the streak-encouragement counter both read
  // from TaskStatusHistory, so form-driven completions were invisible to
  // them. Wrapping write + history together inside one transaction fixes
  // both the audit-trail and the streak-count bug at once.
  const statusChanged = data.status !== undefined && data.status !== existing.status;
  let task;
  if (expectedUpdatedAt) {
    task = await prisma.$transaction(async (tx) => {
      const result = await tx.task.updateMany({
        where: { id: taskId, updatedAt: existing.updatedAt },
        data: updateData,
      });
      if (result.count === 0) {
        // Someone else wrote between our early-exit check and this
        // write. Re-fetch the current updatedAt so the FE sees the
        // freshest conflict info.
        const current = await tx.task.findUnique({
          where: { id: taskId },
          select: { updatedAt: true },
        });
        throw new ConflictError(
          `This task was edited by someone else. Refresh and reapply your changes. (server updatedAt: ${current?.updatedAt.toISOString() ?? 'unknown'})`,
        );
      }
      if (statusChanged) {
        await tx.taskStatusHistory.create({
          data: {
            taskId,
            fromStatus: existing.status,
            toStatus: data.status as TaskStatus,
            changedBy: userId,
          },
        });
      }
      const inner = await tx.task.findUnique({
        where: { id: taskId },
        include: {
          assignee: { select: { id: true, name: true, userType: true } },
          driver: { select: { id: true, name: true, userType: true } },
          creator: { select: { id: true, name: true } },
        },
      });
      if (!inner) throw new NotFoundError('Task');
      return inner;
    });
  } else {
    task = await prisma.$transaction(async (tx) => {
      const inner = await tx.task.update({
        where: { id: taskId },
        data: updateData,
        include: {
          assignee: { select: { id: true, name: true, userType: true } },
          driver: { select: { id: true, name: true, userType: true } },
          creator: { select: { id: true, name: true } },
        },
      });
      if (statusChanged) {
        await tx.taskStatusHistory.create({
          data: {
            taskId,
            fromStatus: existing.status,
            toStatus: data.status as TaskStatus,
            changedBy: userId,
          },
        });
      }
      return inner;
    });
  }

  if (data.isBlocked !== undefined && data.isBlocked !== existing.isBlocked) {
    await logActivity({
      userId,
      projectId: existing.projectId,
      action: data.isBlocked ? 'blocked_task' : 'unblocked_task',
      targetType: 'task',
      targetId: taskId,
      details: { title: task.title, blockerNote: data.blockerNote },
    });
    // Notify on block — non-blocking, but log failures so ops can investigate.
    if (data.isBlocked) {
      const project = await prisma.project.findUnique({ where: { id: existing.projectId }, select: { name: true } });
      notifyTaskBlocked(taskId, existing.projectId, task.title, project?.name || 'Unknown')
        .catch((err) => logger.warn({ err: err?.message }, '[notify] notifyTaskBlocked failed:'));
    }
  }

  // Visibility promotion audit. Flipping a task from internal → client-visible
  // is governance-relevant — especially PROMOTING AN AGENT-FILED follow-up onto
  // the client board (agent-filed tasks are internal by default; a human
  // promoting one is the gate that surfaces an agent proposal to the client).
  // Recorded on the activity log so the "who made this client-visible, and when"
  // question is answerable. `existing` carries the full row, so labels are known.
  if (data.clientVisible === true && existing.clientVisible === false) {
    const agentFiled = Array.isArray(existing.labels) && existing.labels.includes('agent-filed');
    await logActivity({
      userId,
      projectId: existing.projectId,
      action: 'promoted_task_visibility',
      targetType: 'task',
      targetId: taskId,
      details: { title: task.title, agentFiled },
    });
  }

  // Notify on assignee change — non-blocking, but log failures.
  if (data.assigneeId && data.assigneeId !== existing.assigneeId) {
    const project = await prisma.project.findUnique({ where: { id: existing.projectId }, select: { name: true } });
    notifyTaskAssigned(taskId, data.assigneeId, task.title, project?.name || 'Unknown', userId, existing.projectId)
      .catch((err) => logger.warn({ err: err?.message }, '[notify] notifyTaskAssigned failed:'));

    // Auto-subscribe the new assignee (CC feature PR 2026-05-20).
    // They become the owner of this task; subscribe so they get
    // comment + edit notifications going forward.
    subscribeToTask(taskId, data.assigneeId, 'AUTO_ASSIGNEE')
      .catch((err) => logger.warn({ err: err?.message }, '[subscribe] AUTO_ASSIGNEE on reassign failed:'));
  }

  // ── Notify on priority change + due-date change ─────────────────
  //
  // Surfaced by the 2026-05-15 task-lifecycle audit: most edits to
  // a task were silent for the assignee, including time-sensitive
  // changes like priority bumps and deadline moves. Title /
  // description / labels remain silent (low-signal); priority +
  // due-date are surfaced because they materially change what the
  // assignee should be working on next.
  //
  // The assignee here is the CURRENT assignee after the update; if
  // the same PUT both reassigned and bumped priority, the new
  // assignee gets the priority ping (correct — they own the work
  // now). The editor is excluded inside the notify helpers.
  const assigneeForNotify = task.assigneeId; // post-update value
  if (assigneeForNotify && data.priority !== undefined && data.priority !== existing.priority) {
    const project = await prisma.project.findUnique({ where: { id: existing.projectId }, select: { name: true } });
    notifyTaskPriorityChanged({
      taskId,
      projectId: existing.projectId,
      taskTitle: task.title,
      projectName: project?.name ?? 'Unknown',
      assigneeId: assigneeForNotify,
      editorId: userId,
      fromPriority: String(existing.priority),
      toPriority: String(data.priority),
    }).catch((err) => logger.warn({ err: err?.message }, '[notify] notifyTaskPriorityChanged failed:'));
  }
  if (assigneeForNotify && data.dueDate !== undefined) {
    // The PUT serializer accepts both string ('YYYY-MM-DD') + null.
    // Normalize both sides to comparable shapes before deciding to
    // notify — a no-op write of the same date shouldn't ping.
    const existingDateIso = existing.dueDate ? existing.dueDate.toISOString().slice(0, 10) : null;
    const newDateIso = data.dueDate ? new Date(data.dueDate).toISOString().slice(0, 10) : null;
    if (existingDateIso !== newDateIso) {
      const project = await prisma.project.findUnique({ where: { id: existing.projectId }, select: { name: true } });
      notifyTaskDueDateChanged({
        taskId,
        projectId: existing.projectId,
        taskTitle: task.title,
        projectName: project?.name ?? 'Unknown',
        assigneeId: assigneeForNotify,
        editorId: userId,
        newDueDate: newDateIso,
      }).catch((err) => logger.warn({ err: err?.message }, '[notify] notifyTaskDueDateChanged failed:'));
    }
  }

  await logActivity({
    userId,
    projectId: existing.projectId,
    action: 'updated_task',
    targetType: 'task',
    targetId: taskId,
    details: { title: task.title },
  });

  // ── Notify subscribers of significant edits (CC feature 2026-05-20) ─
  //
  // Subscribers receive a single "X edited Y" notification listing
  // the fields that changed. Same set of fields that already trigger
  // field-specific notifications (assignee, priority, due-date) PLUS
  // title, description, status — the changes most worth surfacing.
  //
  // Dedupe rule: anyone already notified by a field-specific helper
  // (assignee, priority, due-date) is excluded from the subscriber
  // fan-out so they don't get a redundant "X edited Y" on top of
  // their targeted ping. The editor themselves is always excluded.
  // Autonomy-grant audit: a change to how much an agent may do without a human
  // is a governance event — record who changed it, from what, to what.
  if (data.autonomyMode !== undefined && data.autonomyMode !== existing.autonomyMode) {
    await recordAutonomyGrant({
      taskId: existing.id,
      fromMode: existing.autonomyMode,
      toMode: data.autonomyMode,
      changedById: userId,
    }).catch(() => undefined);
  }

  const changedFields: string[] = [];
  if (data.title !== undefined && data.title !== existing.title) changedFields.push('title');
  if (data.description !== undefined && data.description !== existing.description) changedFields.push('description');
  if (data.priority !== undefined && data.priority !== existing.priority) changedFields.push('priority');
  if (data.status !== undefined && data.status !== existing.status) changedFields.push('status');
  if (data.dueDate !== undefined) {
    const existingDateIso = existing.dueDate ? existing.dueDate.toISOString().slice(0, 10) : null;
    const newDateIso = data.dueDate ? new Date(data.dueDate).toISOString().slice(0, 10) : null;
    if (existingDateIso !== newDateIso) changedFields.push('due date');
  }
  if (changedFields.length > 0) {
    // Build the exclude set: editor + anyone who got a more-
    // specific notification already (assignee for priority + due-
    // date changes).
    const exclude = new Set<string>([userId]);
    if (assigneeForNotify && (changedFields.includes('priority') || changedFields.includes('due date'))) {
      exclude.add(assigneeForNotify);
    }
    const subscriberIds = await getSubscriberIdsForNotify(taskId, exclude);
    if (subscriberIds.length > 0) {
      const project = await prisma.project.findUnique({ where: { id: existing.projectId }, select: { name: true } });
      const editor = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
      notifyTaskSubscribersOfEdit({
        taskId,
        taskTitle: task.title,
        projectId: existing.projectId,
        projectName: project?.name ?? 'a project',
        editorId: userId,
        editorName: editor?.name ?? 'A teammate',
        changedFields,
        subscriberIds,
      }).catch((err) => logger.warn({ err: err?.message }, '[notify] notifyTaskSubscribersOfEdit failed:'));
    }
  }

  // ── Encouragement on DONE transition (CC feature 2026-05-20) ────
  //
  // Positive reinforcement: when a user moves a task to DONE, send
  // them a "nice work" notification. Streak-aware — if they've
  // closed ≥ 3 today, swap the plain message for a celebratory one.
  //
  // Fires here AND in moveTask (the kanban drag path). Both paths
  // count the same way (TaskStatusHistory toStatus=DONE today).
  if (data.status === 'DONE' && existing.status !== 'DONE') {
    fireCompletionEncouragement(taskId, userId, task.title, existing.projectId)
      .catch((err) => logger.warn({ err: err?.message }, '[notify] completion encouragement failed:'));
  }

  return task;
}

/**
 * Compute today's DONE-transition count for a user + fire the
 * encouragement notification. Shared between updateTask + moveTask
 * so both kanban-drag and form-save paths celebrate the same way.
 *
 * Streak math: counts how many TaskStatusHistory rows the user
 * authored today with `toStatus=DONE`, including the one that
 * JUST landed.
 */
async function fireCompletionEncouragement(
  taskId: string,
  userId: string,
  taskTitle: string,
  projectId: string,
): Promise<void> {
  // Day window — caller's local day approximated by UTC for now;
  // future revision could take tzOffsetMinutes. For the
  // encouragement use case, UTC day is fine — the worst case is a
  // streak fires a few hours late for someone on the West Coast.
  const startOfDay = new Date();
  startOfDay.setUTCHours(0, 0, 0, 0);

  const completedToday = await prisma.taskStatusHistory.count({
    where: {
      changedBy: userId,
      toStatus: 'DONE',
      changedAt: { gte: startOfDay },
    },
  });

  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { name: true },
  });
  await notifyTaskCompletionEncouragement({
    taskId,
    taskTitle,
    projectId,
    projectName: project?.name ?? 'a project',
    completerId: userId,
    tasksCompletedToday: completedToday,
  });
}

/**
 * Move a task's board column to reflect its agent run — the human↔agent "claim
 * lock". A RUNNING run pulls a BACKLOG/TODO task into IN_PROGRESS (so a human
 * sees it's taken); an AWAITING_REVIEW run pushes it to IN_REVIEW. Anything
 * already DONE, or a human-driven column, is left alone. Best-effort and
 * idempotent — a no-op if the task is already where it should be. Never throws
 * into the run lifecycle (the caller swallows).
 */
export async function advanceTaskForRun(taskId: string, runTo: RunStatus): Promise<void> {
  let target: TaskStatus | null = null;
  if (runTo === RunStatus.RUNNING) target = TaskStatus.IN_PROGRESS;
  else if (runTo === RunStatus.AWAITING_REVIEW) target = TaskStatus.IN_REVIEW;
  if (!target) return;

  const task = await prisma.task.findUnique({ where: { id: taskId }, select: { status: true, projectId: true } });
  if (!task || task.status === TaskStatus.DONE || task.status === target) return;
  // Don't drag a task BACKWARD: an already-IN_REVIEW task shouldn't fall back to
  // IN_PROGRESS if a resumed run re-enters RUNNING.
  const order: Record<TaskStatus, number> = {
    [TaskStatus.BACKLOG]: 0, [TaskStatus.TODO]: 1, [TaskStatus.IN_PROGRESS]: 2, [TaskStatus.IN_REVIEW]: 3, [TaskStatus.DONE]: 4,
  };
  if (order[target] <= order[task.status]) return;

  await prisma.task.update({ where: { id: taskId }, data: { status: target } });
}

export async function deleteTask(taskId: string, userId: string) {
  // Fetch the fields we need for both the audit log AND the
  // post-delete notification. Pre-2026-05-15 this only grabbed the
  // bare task; the lifecycle audit added assignee/reviewer/creator
  // so we can notify the humans whose work just disappeared.
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      id: true,
      projectId: true,
      title: true,
      assigneeId: true,
      reviewerId: true,
      creatorId: true,
    },
  });
  if (!task) throw new NotFoundError('Task');

  // Never let a delete silently kill a live agent. AgentRun → Task is
  // onDelete:Cascade, so deleting a task with a non-terminal run would wipe the
  // run + its transcript + receipt out from under a loop that's still burning
  // tokens. Refuse; the human must cancel the agent first (which cleans up the
  // sandbox and finalizes the receipt).
  const liveRun = await prisma.agentRun.findFirst({
    where: { taskId, status: { notIn: [RunStatus.SUCCEEDED, RunStatus.FAILED, RunStatus.CANCELLED] } },
    select: { id: true, status: true },
  });
  if (liveRun) {
    throw new ConflictError(
      `This task has an agent run in progress (${liveRun.status.toLowerCase().replace(/_/g, ' ')}). Cancel the agent run before deleting the task.`,
    );
  }

  // Wrap deletion + audit log in a transaction so we can never end up in the
  // "task deleted but no audit trail" state on partial failure.
  await prisma.$transaction(async (tx) => {
    await tx.task.delete({ where: { id: taskId } });
    await logActivity({
      userId,
      projectId: task.projectId,
      action: 'deleted_task',
      targetType: 'task',
      targetId: taskId,
      details: { title: task.title },
    }, tx);
  });

  // Notify the humans on the task (assignee + reviewer + creator,
  // minus the deleter). Non-blocking — a notification failure must
  // not roll back a successful delete. Surfaced by the 2026-05-15
  // task-lifecycle audit: deletion was silent for the affected
  // humans, who'd discover the loss only by hitting a stale link.
  const project = await prisma.project.findUnique({
    where: { id: task.projectId },
    select: { name: true },
  });
  notifyTaskDeleted({
    taskId,
    projectId: task.projectId,
    taskTitle: task.title,
    projectName: project?.name ?? 'Unknown',
    deletedBy: userId,
    assigneeId: task.assigneeId,
    reviewerId: task.reviewerId,
    creatorId: task.creatorId,
  }).catch((err) => logger.warn({ err: err?.message }, '[notify] notifyTaskDeleted failed:'));
}

/**
 * Nudge a teammate about a task. Sends a notification to the task's
 * current assignee from the requesting user.
 *
 * Anti-spam: 24h cooldown per (task, sender) pair. The second nudge
 * inside the window throws ConflictError so the FE can show
 * "you already nudged about this; give them time."
 *
 * Refused when:
 *   - the task has no assignee (nobody to nudge)
 *   - sender IS the assignee (no self-nudge — would be silly)
 *   - sender has nudged this task within the last 24h
 *
 * Activity log: every successful nudge writes a `nudged_task` row
 * + a TaskNudge row (the dedicated audit + cooldown table).
 */
export async function nudgeTask(
  taskId: string,
  senderId: string,
  message: string | null,
): Promise<void> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      id: true,
      projectId: true,
      title: true,
      assigneeId: true,
      // 2026-05-22 product owner policy: include userType so the FE can mask
      // agent identities for CLIENT viewers (show "Internal team"
      // instead of e.g. Manjari). Backwards-compat — additive field.
      assignee: { select: { id: true, name: true, userType: true } },
      driver: { select: { id: true, name: true, userType: true } },
      project: { select: { name: true } },
    },
  });
  if (!task) throw new NotFoundError('Task');

  if (!task.assigneeId) {
    throw new ValidationError('This task has no assignee — nobody to nudge.');
  }
  if (task.assigneeId === senderId) {
    throw new ValidationError('You can\'t nudge yourself.');
  }

  // Cooldown: refuse a second nudge from the same sender on the
  // same task within the last 24h. Implemented as a single
  // findFirst on the (taskId, senderId, createdAt) index.
  const cooldownCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const recent = await prisma.taskNudge.findFirst({
    where: {
      taskId,
      senderId,
      createdAt: { gte: cooldownCutoff },
    },
    select: { createdAt: true },
    orderBy: { createdAt: 'desc' },
  });
  if (recent) {
    const minutesLeft = Math.ceil(
      (recent.createdAt.getTime() + 24 * 60 * 60 * 1000 - Date.now()) / 60_000,
    );
    const hoursLeft = Math.max(1, Math.ceil(minutesLeft / 60));
    throw new ConflictError(
      `You already nudged this task. Try again in ${hoursLeft} ${hoursLeft === 1 ? 'hour' : 'hours'}.`,
    );
  }

  const sender = await prisma.user.findUnique({
    where: { id: senderId },
    select: { name: true },
  });

  // Record the nudge (audit + cooldown trail) + write activity log
  // in one transaction. The notification fires after the tx
  // commits (fire-and-forget) so a notification failure doesn't
  // undo the recorded nudge.
  await prisma.$transaction(async (tx) => {
    await tx.taskNudge.create({
      data: {
        taskId,
        senderId,
        message: message ?? null,
      },
    });
    await logActivity({
      userId: senderId,
      projectId: task.projectId,
      action: 'nudged_task',
      targetType: 'task',
      targetId: taskId,
      details: {
        title: task.title,
        recipientId: task.assigneeId,
        hasMessage: !!message,
      },
    }, tx);
  });

  notifyTaskNudge({
    taskId,
    taskTitle: task.title,
    projectId: task.projectId,
    projectName: task.project.name ?? 'a project',
    nudgedUserId: task.assigneeId,
    nudgerName: sender?.name ?? 'A teammate',
    message: message ?? null,
  }).catch((err) => logger.warn({ err: err?.message }, '[notify] notifyTaskNudge failed:'));
}

// ─── Bulk ops ────────────────────────────────────────────────────────────
//
// Both bulk paths share the same shape:
//   1. Load every task in one query (avoids N+1 round trips on auth + reads).
//   2. Group by project so we run the per-project membership check exactly
//      once — not once per task.
//   3. Apply per-task with a granular result list — partial failures are
//      reported back rather than rolled back wholesale. This matches the
//      "21 succeeded, 2 blocked by AC done-gate" UX the FE wants to show.
//
// `taskIds` is already capped at MAX_BULK by the validator. The whole
// operation is best-effort serial; if 200 tasks each take ~10ms this is
// still <2s, well inside the request timeout. Chasing further parallelism
// would gain little and risk row-lock contention on the same project's
// `tasks` table.


/**
 * Apply the same patch to many tasks. Per-task auth: caller must hold
 * `task.edit_any` OR be the assignee/creator AND a current member of the
 * task's project. Per-task validation: assigneeId must be a member of the
 * task's project; sprintId / epicId must belong to the same project as
 * the task (cross-project moves are rejected).
 */
// ─── Bulk operations ──────────────────────────────────────────────────────
// Extracted to ./task.bulk.ts (bulkUpdateTasks, previewBulkDeleteCascade,
// bulkDeleteTasks). Re-exported so existing task.service importers are unchanged.
export { bulkUpdateTasks, previewBulkDeleteCascade, bulkDeleteTasks } from './task.bulk';

export async function moveTask(
  taskId: string,
  newStatus: TaskStatus,
  sortOrder: number | undefined,
  userId: string,
  user: { userType: 'HUMAN' | 'AGENT'; role: UserRole },
  // 2026-06 collaboration hardening. The board was the ONE mutation with
  // no optimistic-locking guard — two people dragging the same card was a
  // silent last-write-wins. Pass the card's last-known `updatedAt` (from
  // the cache the drag started against); the move is refused if someone
  // else moved it in between. OPT-IN, mirrors updateTask.
  expectedUpdatedAt?: string,
) {
  const task = await prisma.task.findUnique({ where: { id: taskId } });
  if (!task) throw new NotFoundError('Task');

  // Fail-fast conflict detection before the state-machine + gate chain.
  if (expectedUpdatedAt && task.updatedAt.toISOString() !== expectedUpdatedAt) {
    throw new ConflictError(
      `This task was moved by someone else. Refresh and try again. (server updatedAt: ${task.updatedAt.toISOString()})`,
    );
  }

  const oldStatus = task.status;

  // State-machine + agent-Done-gate run OUTSIDE the tx — they don't read
  // mutable state (transition map is static; agent gate keys on user+role
  // which can't change for THIS request).
  if (oldStatus !== newStatus) {
    assertLegalTransition(oldStatus, newStatus);
    await enforceAgentDoneGate(newStatus, user);
    // Active statuses need an owner. A drag doesn't change the assignee,
    // so the task's current assignee is the effective one.
    assertAssigneeForActiveStatus(newStatus, task.assigneeId);
  }

  // If no sortOrder provided, append at end
  if (sortOrder === undefined) {
    const maxOrder = await prisma.task.aggregate({
      where: { projectId: task.projectId, status: newStatus },
      _max: { sortOrder: true },
    });
    sortOrder = (maxOrder._max.sortOrder || 0) + 1;
  }

  // Wrap update + status history + activity log atomically. Previously the
  // history write was fire-and-forget (`.catch(() => {})`) which meant a
  // status change could land in the DB without a corresponding history row.
  //
  // 2026-05-23 audit fix: the AC Done-gate now runs INSIDE the transaction
  // by re-reading the task's acceptanceCriteria field at write time. The
  // previous shape (check outside, write inside) had a TOCTOU race — a
  // concurrent AC uncheck between read and write could let a task land
  // in DONE with unchecked AC. Re-reading inside the tx closes the window
  // for the common interleaving; Serializable isolation isn't worth the
  // overhead given the read+write happen back-to-back in the same fork.
  const updated = await prisma.$transaction(async (tx) => {
    if (oldStatus !== newStatus && newStatus === 'DONE') {
      const fresh = await tx.task.findUnique({
        where: { id: taskId },
        select: { acceptanceCriteria: true },
      });
      // Same gate as before, but reading the LATEST acceptanceCriteria
      // — not the snapshot from before any concurrent edit.
      enforceDoneGate({ acceptanceCriteria: fresh?.acceptanceCriteria }, newStatus);
    }

    // 2026-05-22 product owner policy: include userType so the FE can mask agent
    // identities for CLIENT viewers (show "Internal team" instead of e.g.
    // Manjari). Backwards-compat — additive field.
    const moveInclude = {
      assignee: { select: { id: true, name: true, userType: true } },
      driver: { select: { id: true, name: true, userType: true } },
      creator: { select: { id: true, name: true } },
    };

    let result;
    if (expectedUpdatedAt) {
      // Race-safe write: guard on updatedAt so a move that lost the race
      // between the fail-fast check above and here surfaces as a 409
      // rather than clobbering the other person's move.
      const guarded = await tx.task.updateMany({
        where: { id: taskId, updatedAt: task.updatedAt },
        data: { status: newStatus, sortOrder },
      });
      if (guarded.count === 0) {
        const current = await tx.task.findUnique({
          where: { id: taskId },
          select: { updatedAt: true },
        });
        throw new ConflictError(
          `This task was moved by someone else. Refresh and try again. (server updatedAt: ${current?.updatedAt.toISOString() ?? 'unknown'})`,
        );
      }
      const inner = await tx.task.findUnique({ where: { id: taskId }, include: moveInclude });
      if (!inner) throw new NotFoundError('Task');
      result = inner;
    } else {
      result = await tx.task.update({
        where: { id: taskId },
        data: { status: newStatus, sortOrder },
        include: moveInclude,
      });
    }

    if (oldStatus !== newStatus) {
      await tx.taskStatusHistory.create({
        data: { taskId, fromStatus: oldStatus, toStatus: newStatus, changedBy: userId },
      });
    }

    await logActivity({
      userId,
      projectId: task.projectId,
      action: 'moved_task',
      targetType: 'task',
      targetId: taskId,
      details: { title: task.title, from: oldStatus, to: newStatus },
    }, tx);

    return result;
  });

  // Encouragement on DONE transition (CC feature 2026-05-20).
  // Mirror of the updateTask path so kanban-drag completions
  // celebrate the same way as form-save completions.
  if (oldStatus !== newStatus && newStatus === 'DONE') {
    fireCompletionEncouragement(taskId, userId, task.title, task.projectId)
      .catch((err) => logger.warn({ err: err?.message }, '[notify] completion encouragement failed:'));
  }

  return updated;
}

export async function reorderTask(taskId: string, newSortOrder: number) {
  const task = await prisma.task.findUnique({ where: { id: taskId } });
  if (!task) throw new NotFoundError('Task');

  return prisma.task.update({
    where: { id: taskId },
    data: { sortOrder: newSortOrder },
  });
}

/* ─────────────────────────────────────────────────────────────────────────────
   Review workflow (PR B, feature #5).

   Two service entry points:
     - `requestReview` — explicit handoff. Sets reviewer fields, moves the
        task to IN_REVIEW (if it isn't already), optionally posts a note as
        a Comment, notifies the reviewer, logs activity.
     - `decideReview`  — the reviewer (or admin) approves or asks for
        changes. APPROVE → DONE through the same Done-gate kanban-drag
        uses; REQUEST_CHANGES → IN_PROGRESS and REQUIRES a comment.
        Either path clears the reviewer fields so the task is "ready for
        next" cleanly.

   Authorization model:
     - `requestReview` requires the role permission `task.request_review`
        AND project membership. Assignee + creator may also request a
        review on their OWN task without that permission (covers the
        engineer-handing-to-PM case for an org that revokes the role
        permission from engineers).
     - `decideReview` uses ROW-LEVEL authorisation: `task.reviewerId ===
        actor.id` or actor is SUPER_ADMIN / ADMIN. No role permission
        needed — the data IS the gate.
   ─────────────────────────────────────────────────────────────────── */

interface ReviewActor {
  id: string;
  role: UserRole;
  userType: 'HUMAN' | 'AGENT';
}

export async function requestReview(
  taskId: string,
  reviewerId: string,
  note: string | null,
  actor: ReviewActor,
) {
  if (!reviewerId) throw new ValidationError('reviewerId is required');
  if (reviewerId === actor.id) {
    throw new ValidationError('Cannot request a review from yourself');
  }

  const task = await prisma.task.findUnique({ where: { id: taskId } });
  if (!task) throw new NotFoundError('Task');

  // Done isn't a state you "send for review" from — finishing review IS
  // what gets you to Done. Refuse early so the UI's surfaced action set
  // matches what the server accepts.
  if (task.status === 'DONE') {
    throw new ValidationError('This task is already Done — reopen it before requesting review');
  }
  if (task.status === 'BACKLOG') {
    // assertLegalTransition would also catch this (BACKLOG → IN_REVIEW
    // is illegal), but a hand-crafted error message reads better.
    throw new ValidationError('Move the task out of Backlog before requesting review');
  }

  // Permission check: role-permission OR own task.
  const canRequestRole = await checkPermission(actor.role, 'task.request_review');
  const isOwn = task.assigneeId === actor.id || task.creatorId === actor.id;
  if (!canRequestRole && !isOwn) {
    throw new ForbiddenError('You do not have permission to request a review on this task');
  }

  // Verify the actor is a member of the project (defense in depth on top
  // of the projectAccess middleware that gated the route).
  const actorMembership = await prisma.projectMember.findUnique({
    where: { userId_projectId: { userId: actor.id, projectId: task.projectId } },
    select: { id: true },
  });
  if (!actorMembership && !['SUPER_ADMIN', 'ADMIN'].includes(actor.role)) {
    throw new ForbiddenError('Not a member of this project');
  }

  // Reviewer must also be a project member. We allow CLIENT members (the
  // whole point of this feature) — the membership check is role-blind.
  // We also require the reviewer's user account to be active so a
  // deactivated account can't be tagged.
  const reviewerMembership = await prisma.projectMember.findFirst({
    where: {
      projectId: task.projectId,
      userId: reviewerId,
      user: { isActive: true },
    },
    select: { id: true, user: { select: { id: true, name: true, role: true } } },
  });
  if (!reviewerMembership) {
    throw new ValidationError('Reviewer must be an active member of this project');
  }

  // State machine + agent gate. We're not approving (target is IN_REVIEW,
  // not DONE), so enforceDoneGate doesn't apply, but the legal-transition
  // gate is the same one moveTask uses.
  const oldStatus = task.status;
  const targetStatus: TaskStatus = 'IN_REVIEW';
  if (oldStatus !== targetStatus) {
    assertLegalTransition(oldStatus, targetStatus);
  }

  const updated = await prisma.$transaction(async (tx) => {
    // Compute next sortOrder in the target column. We only need this
    // when the task is actually moving columns; staying in IN_REVIEW
    // keeps its sortOrder.
    let nextSortOrder: number | undefined;
    if (oldStatus !== targetStatus) {
      const maxOrder = await tx.task.aggregate({
        where: { projectId: task.projectId, status: targetStatus },
        _max: { sortOrder: true },
      });
      nextSortOrder = (maxOrder._max.sortOrder || 0) + 1;
    }

    const result = await tx.task.update({
      where: { id: taskId },
      data: {
        reviewerId,
        reviewRequestedAt: new Date(),
        reviewRequestedById: actor.id,
        status: targetStatus,
        ...(nextSortOrder !== undefined && { sortOrder: nextSortOrder }),
      },
      include: {
        // 2026-05-22 product owner policy: include userType so the FE can mask
      // agent identities for CLIENT viewers (show "Internal team"
      // instead of e.g. Manjari). Backwards-compat — additive field.
      assignee: { select: { id: true, name: true, userType: true } },
      driver: { select: { id: true, name: true, userType: true } },
        creator: { select: { id: true, name: true } },
        reviewer: { select: { id: true, name: true, role: true } },
        reviewRequester: { select: { id: true, name: true } },
        project: { select: { id: true, name: true, slug: true } },
      },
    });

    if (oldStatus !== targetStatus) {
      await tx.taskStatusHistory.create({
        data: { taskId, fromStatus: oldStatus, toStatus: targetStatus, changedBy: actor.id },
      });
    }

    // Optional note → posted as a comment so it lives next to the task
    // discussion (and shows up in the daily "what shipped today" wrap-up
    // if the task lands today).
    const trimmedNote = (note ?? '').trim();
    if (trimmedNote) {
      await tx.comment.create({
        data: {
          projectId: task.projectId,
          taskId,
          content: trimmedNote,
          authorId: actor.id,
        },
      });
    }

    await logActivity({
      userId: actor.id,
      projectId: task.projectId,
      action: 'review_requested',
      targetType: 'task',
      targetId: taskId,
      details: {
        title: task.title,
        reviewerId,
        reviewerName: reviewerMembership.user.name,
        from: oldStatus,
        to: targetStatus,
      },
    }, tx);

    return result;
  });

  // Notify the reviewer outside the transaction — a notification failure
  // shouldn't roll back the review request itself.
  await notifyReviewRequested({
    taskId,
    projectId: task.projectId,
    taskTitle: task.title,
    projectName: updated.project.name,
    reviewerId,
    requesterName: 'Someone', // overridden below if available
    reviewerIsClient: reviewerMembership.user.role === 'CLIENT',
  }).catch((err) => {
    logger.warn({ err: err?.message }, '[review] notifyReviewRequested failed:');
  });

  // Auto-subscribe the new reviewer (CC feature PR 2026-05-20). They
  // own the next step of the workflow — every comment + edit until
  // they decide matters to them.
  subscribeToTask(taskId, reviewerId, 'AUTO_REVIEWER')
    .catch((err) => logger.warn({ err: err?.message }, '[subscribe] AUTO_REVIEWER failed:'));

  return updated;
}

export async function decideReview(
  taskId: string,
  decision: 'APPROVE' | 'REQUEST_CHANGES',
  comment: string | null,
  actor: ReviewActor,
) {
  const task = await prisma.task.findUnique({ where: { id: taskId } });
  if (!task) throw new NotFoundError('Task');

  if (task.status !== 'IN_REVIEW') {
    throw new ValidationError('This task is not currently under review');
  }
  if (!task.reviewerId) {
    // Defensive — shouldn't happen if status is IN_REVIEW + requestReview
    // is the only path in, but rows might exist from before this feature.
    throw new ValidationError('No reviewer is assigned to this task');
  }

  // Row-level authorisation: the designated reviewer can decide, or an
  // admin can override (covers "reviewer is on PTO; admin closes out").
  const isReviewer = task.reviewerId === actor.id;
  const isAdmin = actor.role === 'SUPER_ADMIN' || actor.role === 'ADMIN';
  if (!isReviewer && !isAdmin) {
    throw new ForbiddenError('Only the requested reviewer (or an admin) can decide this review');
  }

  // REQUEST_CHANGES needs a comment. The form prompts for one but we enforce
  // it here too so a hand-crafted POST can't bypass.
  const trimmedComment = (comment ?? '').trim();
  if (decision === 'REQUEST_CHANGES' && trimmedComment.length === 0) {
    throw new ValidationError('A comment is required when requesting changes');
  }

  const targetStatus: TaskStatus = decision === 'APPROVE' ? 'DONE' : 'IN_PROGRESS';

  // The Done-gate (acceptance-criteria + agent gate) applies to APPROVE.
  if (decision === 'APPROVE') {
    enforceDoneGate(task, targetStatus);
    await enforceAgentDoneGate(targetStatus, { userType: actor.userType, role: actor.role });
  }
  // assertLegalTransition isn't needed here — IN_REVIEW → DONE and
  // IN_REVIEW → IN_PROGRESS are both legal under the state machine.

  const updated = await prisma.$transaction(async (tx) => {
    // Recompute sortOrder for the target column so the card lands at the
    // bottom of its new pile (matches moveTask's behaviour).
    const maxOrder = await tx.task.aggregate({
      where: { projectId: task.projectId, status: targetStatus },
      _max: { sortOrder: true },
    });
    const nextSortOrder = (maxOrder._max.sortOrder || 0) + 1;

    const result = await tx.task.update({
      where: { id: taskId },
      data: {
        status: targetStatus,
        sortOrder: nextSortOrder,
        // Clear the review pointer set so the next state is "ready for
        // next" rather than carrying a stale reviewer.
        reviewerId: null,
        reviewRequestedAt: null,
        reviewRequestedById: null,
      },
      include: {
        // 2026-05-22 product owner policy: include userType so the FE can mask
      // agent identities for CLIENT viewers (show "Internal team"
      // instead of e.g. Manjari). Backwards-compat — additive field.
      assignee: { select: { id: true, name: true, userType: true } },
      driver: { select: { id: true, name: true, userType: true } },
        creator: { select: { id: true, name: true } },
        reviewer: { select: { id: true, name: true } },
        project: { select: { id: true, name: true, slug: true } },
      },
    });

    await tx.taskStatusHistory.create({
      data: {
        taskId,
        fromStatus: task.status,
        toStatus: targetStatus,
        changedBy: actor.id,
      },
    });

    if (trimmedComment.length > 0) {
      await tx.comment.create({
        data: {
          projectId: task.projectId,
          taskId,
          content: trimmedComment,
          authorId: actor.id,
        },
      });
    }

    await logActivity({
      userId: actor.id,
      projectId: task.projectId,
      action: decision === 'APPROVE' ? 'review_approved' : 'review_changes_requested',
      targetType: 'task',
      targetId: taskId,
      details: { title: task.title, from: task.status, to: targetStatus },
    }, tx);

    return result;
  });

  // Notify the assignee (or skip if there isn't one — e.g. client-
  // requested tasks may not be assigned yet at the time of decision).
  await notifyReviewDecided({
    taskId,
    projectId: task.projectId,
    taskTitle: task.title,
    projectName: updated.project.name,
    assigneeId: updated.assignee?.id ?? null,
    reviewerName: 'A reviewer', // overridden by upstream if needed
    decision,
  }).catch((err) => {
    logger.warn({ err: err?.message }, '[review] notifyReviewDecided failed:');
  });

  return updated;
}

/* ─────────────────────────────────────────────────────────────────────────────
   Subtasks + Acceptance Criteria

   Both are stored as JSON arrays of `{ id, text, done }` on Task. They share
   identical update semantics — bulk-replace the whole array — so we share the
   same internal helper. The route exposes them as two endpoints for clarity
   (and so a future migration to separate tables is a clean swap).
   ─────────────────────────────────────────────────────────────────────────── */

type ChecklistItem = { id: string; text: string; done: boolean };

function sanitizeChecklist(input: unknown): ChecklistItem[] {
  if (!Array.isArray(input)) {
    throw new ValidationError('Expected an array of checklist items.');
  }
  return input.map((raw, idx) => {
    if (!raw || typeof raw !== 'object') {
      throw new ValidationError(`Item ${idx}: expected an object with id, text, done.`);
    }
    const item = raw as Record<string, unknown>;
    const text = typeof item.text === 'string' ? item.text.trim() : '';
    if (text.length === 0) {
      throw new ValidationError(`Item ${idx}: text is required.`);
    }
    if (text.length > 500) {
      throw new ValidationError(`Item ${idx}: text exceeds 500 characters.`);
    }
    const id = typeof item.id === 'string' && item.id.length > 0 && item.id.length <= 64
      ? item.id
      // Generate a stable id if missing — works on Node 18+
      : (globalThis as any).crypto?.randomUUID?.() ?? `c_${Date.now()}_${idx}`;
    return { id, text, done: item.done === true };
  });
}

async function updateChecklistField(
  taskId: string,
  field: 'subtasks' | 'acceptanceCriteria',
  rawItems: unknown,
  userId: string,
) {
  const items = sanitizeChecklist(rawItems);
  // Hard cap to defend against runaway client payloads (huge arrays would
  // bloat the row and slow up every task fetch).
  if (items.length > 50) {
    throw new ValidationError('Up to 50 items allowed.');
  }

  const task = await prisma.task.findUnique({ where: { id: taskId } });
  if (!task) throw new NotFoundError('Task');

  const updated = await prisma.$transaction(async (tx) => {
    const result = await tx.task.update({
      where: { id: taskId },
      data: { [field]: items },
      include: {
        // 2026-05-22 product owner policy: include userType so the FE can mask
      // agent identities for CLIENT viewers (show "Internal team"
      // instead of e.g. Manjari). Backwards-compat — additive field.
      assignee: { select: { id: true, name: true, userType: true } },
      driver: { select: { id: true, name: true, userType: true } },
        creator: { select: { id: true, name: true } },
      },
    });
    await logActivity({
      userId,
      projectId: task.projectId,
      action: field === 'subtasks' ? 'updated_subtasks' : 'updated_acceptance_criteria',
      targetType: 'task',
      targetId: taskId,
      details: { count: items.length, done: items.filter((i) => i.done).length },
    }, tx);
    return result;
  });

  return updated;
}

export function updateSubtasks(taskId: string, items: unknown, userId: string) {
  return updateChecklistField(taskId, 'subtasks', items, userId);
}

export function updateAcceptanceCriteria(taskId: string, items: unknown, userId: string) {
  return updateChecklistField(taskId, 'acceptanceCriteria', items, userId);
}

export async function getMyTasks(userId: string, userRole: UserRole) {
  // Filter to tasks the user can ACTUALLY open. Mirrors `taskAccess`
  // middleware logic so the dashboard's contract is honest: every task
  // shown is clickable.
  //
  // Team feedback #8: previously this returned every task where
  // assigneeId = userId regardless of project membership, so an engineer
  // could see (on their dashboard) tasks in a project they were no longer
  // a member of — clicking returned "Task not found" because the detail-
  // page fetch hit a 403 from taskAccess middleware.
  //
  // Users with `project.view_all` (admins/super-admins) skip the
  // membership filter — they can open tasks in any project, so showing
  // every assignment is correct for them. Everyone else is filtered to
  // tasks in projects they're a current member of.
  const canViewAllProjects = await checkPermission(userRole, 'project.view_all');

  const where: any = { assigneeId: userId };
  if (!canViewAllProjects) {
    const memberships = await prisma.projectMember.findMany({
      where: { userId },
      select: { projectId: true },
    });
    where.projectId = { in: memberships.map((m) => m.projectId) };
  }

  // Hide DONE tasks older than 60 days from "My Tasks" so a long-tenured
  // engineer doesn't load 1000+ rows on each dashboard render (QA K-H5).
  // Active tasks always show; recently-completed tasks (within 60 days)
  // also show so users have a "what did I just finish" view. Older done
  // tasks are still reachable via project boards.
  const SIXTY_DAYS_AGO = new Date(Date.now() - 60 * 86_400_000);
  where.OR = [
    { status: { not: 'DONE' } },
    { status: 'DONE', updatedAt: { gte: SIXTY_DAYS_AGO } },
  ];

  return prisma.task.findMany({
    where,
    include: {
      project: { select: { id: true, name: true, slug: true } },
      // 2026-05-22 product owner policy: include userType so the FE can mask
      // agent identities for CLIENT viewers (show "Internal team"
      // instead of e.g. Manjari). Backwards-compat — additive field.
      assignee: { select: { id: true, name: true, userType: true } },
      driver: { select: { id: true, name: true, userType: true } },
      creator: { select: { id: true, name: true } },
      sprint: { select: { id: true, name: true, number: true } },
      epic: { select: { id: true, title: true, color: true } },
      _count: { select: { comments: true } },
    },
    orderBy: [{ priority: 'asc' }, { dueDate: 'asc' }],
    // Hard cap so even with the 60-day filter someone can't blow up the
    // dashboard by being assigned 500 active tasks. 200 covers any
    // realistic individual workload while keeping the response sub-50ms.
    take: 200,
  });
}

/**
 * Task read paths — the query side of task.service, extracted so the mutation
 * core is smaller. task.service.ts re-exports these, so callers are unchanged.
 *
 *   - listTasks / getTask — the primary reads (visibility-scoped, agent-masked).
 *   - buildTaskWhere (private) — the shared filter/visibility WHERE builder.
 *   - countTasksByStatus / listTaskIds — column rollups + flat id lists for the
 *     "select all in column" bulk affordance.
 *
 * Every path applies the same per-project visibility gate (canViewProjectInternal)
 * and agent-visibility masking as the rest of the module.
 */
import { UserRole, TaskStatus, Prisma } from '@prisma/client';
import prisma from '../config/database';
import { NotFoundError, ForbiddenError } from '../utils/errors';
import { checkPermission, canViewProjectInternal } from './rbac.service';
import {
  commentsVisibleTo,
  viewerCanSeeAgents,
  EXCLUDE_AGENT_ASSIGNED_TASKS,
  maskAgentActor,
} from '../lib/agentVisibility';

/**
 * Apply the board search term to a task `where`. Matches the title, the
 * description prose, OR an exact task-number ref ("42" / "PROJ-42") — so a
 * phrase that only appears in the body, or a task reference, both find the
 * task. Prisma treats the top-level `OR` as a single AND-branch, so search is
 * ANDed with the visibility/status/agent constraints already on `where` — it
 * never widens what the viewer may see. Shared by every task-list where-builder
 * so the board list + column-count pills search identically.
 */
export function applyTaskSearch(where: Record<string, unknown>, search: string | undefined): void {
  const q = (search ?? '').trim();
  if (!q) return;
  const or: Record<string, unknown>[] = [
    { title: { contains: q, mode: 'insensitive' } },
    { description: { contains: q, mode: 'insensitive' } },
  ];
  // Anchored number / `<slug>-<number>` → exact task number (so "login v2"
  // doesn't spuriously match task #2 via a loose partial). Bounded + anchored
  // with disjoint classes ([a-z] vs \d) — no catastrophic backtracking; the
  // linter's heuristic false-positives on the nested quantifier.
  // eslint-disable-next-line security/detect-unsafe-regex
  const ref = /^(?:[a-z]+-)?(\d+)$/i.exec(q);
  if (ref) {
    const n = Number(ref[1]);
    if (Number.isInteger(n) && n > 0 && n < 2_147_483_647) or.push({ taskNumber: n });
  }
  where.OR = or;
}

export async function listTasks(
  projectId: string,
  viewer: { id?: string; role: UserRole; canViewAgents?: boolean | null },
  filters: any = {},
) {
  const where: any = { projectId };

  // Visibility gate: only viewers who can see this project's internal work
  // get the non-client-visible tasks. Uses the PER-PROJECT check so a CLIENT
  // member granted full access (ProjectMember.fullAccess) sees the entire
  // backlog for THIS project — while staying client-visible-only on other
  // projects. (Was a role-level checkPermission that silently ignored both
  // the per-project grant and the legacy global extendedClientAccess flag.)
  const canViewInternal = await canViewProjectInternal(viewer, projectId);
  if (!canViewInternal) {
    where.clientVisible = true;
  }

  // 2026-06-01 — Agent visibility lockdown. Tasks assigned to an AI
  // agent are hidden from anyone not on the agent-visibility allowlist
  // (SUPER_ADMIN is implicitly allowed). Server-side so agent work
  // never reaches an unauthorised client. Null-assignee + human-
  // assigned tasks pass through (see EXCLUDE_AGENT_ASSIGNED_TASKS).
  if (!viewerCanSeeAgents(viewer)) {
    Object.assign(where, EXCLUDE_AGENT_ASSIGNED_TASKS);
  }

  if (filters.status) where.status = filters.status;
  if (filters.priority) where.priority = filters.priority;
  if (filters.assigneeId) where.assigneeId = filters.assigneeId;
  if (filters.isBlocked !== undefined) where.isBlocked = filters.isBlocked === 'true';
  if (filters.clientVisible !== undefined) where.clientVisible = filters.clientVisible === 'true';
  applyTaskSearch(where, filters.search);
  // Product scoping (PR C). The string `'none'` is a sentinel for
  // "tasks with no product" — used by the admin "unassigned" bucket.
  if (filters.productId === 'none') {
    where.productId = null;
  } else if (filters.productId) {
    where.productId = filters.productId;
  }
  // Task-type filter — used by the bug list views ("show me all the
  // BUGs on this product"). Accepts any of the TaskType enum values.
  if (filters.taskType) where.taskType = filters.taskType;

  // Pagination. The kanban board pages per project (200/page via
  // useTasksInfinite + offset), so a 1000+ task project is reached across
  // several bounded pages — no single request needs to be unbounded. Default
  // 200 when no limit is passed (legacy callers keep their payload size); a
  // requested limit is honored UP TO MAX_LIMIT. The cap is the DoS guard
  // restored after #208 removed it: 2000 is 10 board-pages, generous for any
  // real request while refusing a `?limit=100000` payload bomb.
  const DEFAULT_LIMIT = 200;
  const MAX_LIMIT = 2000;
  const requestedLimit = Number.parseInt(String(filters.limit ?? ''), 10);
  const take = Number.isFinite(requestedLimit) && requestedLimit > 0
    ? Math.min(requestedLimit, MAX_LIMIT)
    : DEFAULT_LIMIT;
  const requestedOffset = Number.parseInt(String(filters.offset ?? ''), 10);
  const skip = Number.isFinite(requestedOffset) && requestedOffset > 0 ? requestedOffset : 0;

  const tasks = await prisma.task.findMany({
    where,
    include: {
      // 2026-05-22 product owner policy: include userType so the FE can mask
      // agent identities for CLIENT viewers (show "Internal team"
      // instead of e.g. Byte). Backwards-compat — additive field.
      assignee: { select: { id: true, name: true, userType: true } },
      driver: { select: { id: true, name: true, userType: true } },
      // Skill routing — the crew skill this task runs with (badge on the card).
      skill: { select: { id: true, name: true } },
      // userType added to creator/reviewer/reviewRequester (2026-06-01)
      // so agent identities can be masked for unauthorised viewers on
      // otherwise-visible (human-assigned) tasks.
      creator: { select: { id: true, name: true, userType: true } },
      reviewer: { select: { id: true, name: true, role: true, userType: true } },
      reviewRequester: { select: { id: true, name: true, userType: true } },
      project: { select: { id: true, name: true, slug: true } },
      sprint: { select: { id: true, name: true, number: true } },
      epic: { select: { id: true, title: true, color: true } },
      product: { select: { id: true, name: true, slug: true, color: true, icon: true } },
      _count: { select: { comments: { where: commentsVisibleTo(viewer) } } },
      // Last "moved into current status" timestamp powers aging dots on
      // the kanban — task.updatedAt is too noisy (every comment, every
      // subtask bumps it). We need the latest history row whose
      // `toStatus === task.status`, NOT just the latest history row,
      // because a task that bounced (TODO → DONE → IN_PROGRESS) has a
      // most-recent row of `toStatus: IN_PROGRESS` that matches but a
      // task that's currently TODO with most-recent `toStatus: DONE`
      // would match nothing if we only pulled `take: 1` (QA K-H4).
      // Filtering by `toStatus = current status` directly via Prisma's
      // raw `where` isn't expressible without per-task knowledge, so
      // we fetch the last 5 rows and post-filter client-side. Five is
      // enough for any realistic bounce pattern.
      statusHistory: {
        orderBy: { changedAt: 'desc' },
        take: 5,
        select: { changedAt: true, toStatus: true },
      },
      // Latest agent run — powers the "agentic execution" signals on the board
      // card (run status + model + its PR). One batched sub-query; nulled below
      // for viewers who can't see agents. Additive + backwards-compatible.
      agentRuns: {
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: {
          id: true,
          status: true,
          model: true,
          autonomyMode: true, // per-run trust level snapshot — powers the card's autonomy pill
          startedAt: true, // first RUNNING transition — for live/elapsed duration
          endedAt: true,   // terminal transition — for a finished run's duration
          // The run's most recent step — the "reasoning strip" the card shows
          // while an agent is live, so a human sees WHAT it's doing right now
          // without opening the drawer.
          steps: {
            orderBy: { seq: 'desc' },
            take: 1,
            select: { type: true, title: true },
          },
          // The run's most recent pull request (delivery signal on the card).
          pullRequests: {
            orderBy: { openedAt: 'desc' },
            take: 1,
            select: { number: true, url: true, state: true },
          },
        },
      },
    },
    orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    take,
    skip,
  });

  const now = Date.now();
  const canSeeAgents = viewerCanSeeAgents(viewer);

  // How many distinct agents have executed a run on each task — the card's
  // "N agents" occupancy signal. One batched groupBy over the page's tasks
  // (not per-task), gated behind agent visibility so we don't even query for
  // viewers who can't see agents.
  const agentCountByTask = new Map<string, number>();
  if (canSeeAgents && tasks.length > 0) {
    const groups = await prisma.agentRun.groupBy({
      by: ['taskId', 'agentId'],
      where: { taskId: { in: tasks.map((t) => t.id) } },
    });
    for (const g of groups) agentCountByTask.set(g.taskId, (agentCountByTask.get(g.taskId) ?? 0) + 1);
  }

  return tasks.map((t) => {
    // Find the most recent history row whose toStatus matches the current
    // status — that's the moment this task entered its current column.
    const lastEntry = t.statusHistory.find((h) => h.toStatus === t.status);
    const enteredCurrentStatusAt = lastEntry?.changedAt ?? t.createdAt;
    const ageMs = now - enteredCurrentStatusAt.getTime();
    const ageDays = Math.max(0, Math.floor(ageMs / 86_400_000));
    const { statusHistory, agentRuns, ...rest } = t;
    // Mask agent identities on the people fields for unauthorised
    // viewers. (Agent-ASSIGNED tasks are already filtered out above, so
    // assignee here is human; this catches a human-assigned task that an
    // agent created or reviews.)
    return {
      ...rest,
      assignee: maskAgentActor(rest.assignee, canSeeAgents),
      driver: maskAgentActor(rest.driver, canSeeAgents),
      creator: maskAgentActor(rest.creator, canSeeAgents),
      reviewer: maskAgentActor(rest.reviewer, canSeeAgents),
      reviewRequester: maskAgentActor(rest.reviewRequester, canSeeAgents),
      // Agent execution signal — only for viewers who can see agents. Flatten
      // the run's latest PR (if any) onto the run summary the card consumes.
      latestRun: canSeeAgents && agentRuns?.[0]
        ? {
            id: agentRuns[0].id,
            status: agentRuns[0].status,
            model: agentRuns[0].model,
            autonomyMode: agentRuns[0].autonomyMode,
            startedAt: agentRuns[0].startedAt,
            endedAt: agentRuns[0].endedAt,
            // The latest step title — the card's live "reasoning strip".
            latestStep: agentRuns[0].steps?.[0] ?? null,
            pullRequest: agentRuns[0].pullRequests?.[0] ?? null,
          }
        : null,
      agentCount: canSeeAgents ? (agentCountByTask.get(t.id) ?? 0) : null,
      enteredCurrentStatusAt,
      currentStatusAgeDays: ageDays,
    };
  });
}

/**
 * Build the same visibility-aware `where` clause `listTasks` uses, without
 * the pagination/order/include bits. Shared by `countTasksByStatus` and
 * `listTaskIds` so a CLIENT's counts/ids stay in lockstep with what their
 * paginated listing actually returns (no "count says 423, scroll shows 88"
 * mismatch caused by visibility filters).
 */
async function buildTaskWhere(
  projectId: string,
  viewer: { id?: string; role: UserRole; canViewAgents?: boolean | null },
  filters: any = {},
): Promise<any> {
  const where: any = { projectId };
  const canViewInternal = await canViewProjectInternal(viewer, projectId);
  if (!canViewInternal) where.clientVisible = true;
  if (!viewerCanSeeAgents(viewer)) Object.assign(where, EXCLUDE_AGENT_ASSIGNED_TASKS);

  if (filters.status) where.status = filters.status;
  if (filters.priority) where.priority = filters.priority;
  if (filters.assigneeId) where.assigneeId = filters.assigneeId;
  if (filters.isBlocked !== undefined) where.isBlocked = filters.isBlocked === 'true';
  if (filters.clientVisible !== undefined) where.clientVisible = filters.clientVisible === 'true';
  applyTaskSearch(where, filters.search);
  if (filters.productId === 'none') where.productId = null;
  else if (filters.productId) where.productId = filters.productId;
  if (filters.taskType) where.taskType = filters.taskType;
  return where;
}

/**
 * Group-by-status count for a project. Powers the kanban column headers and
 * the BoardPage status strip — both need totals that include unloaded
 * (un-paginated) tasks. Cheap query: index on (projectId, status) covers it.
 * Filters (productId, search, assigneeId, etc.) are honored so the strip
 * reflects whatever filter the user has applied to the board.
 */
export async function countTasksByStatus(
  projectId: string,
  viewer: { id?: string; role: UserRole; canViewAgents?: boolean | null },
  filters: any = {},
): Promise<Record<string, number>> {
  // Strip `status` from the filter — we want a count PER status, not a single
  // status's count. Everything else (visibility, productId, search...) applies.
  const { status: _ignored, ...rest } = filters ?? {};
  const where = await buildTaskWhere(projectId, viewer, rest);
  const rows = await prisma.task.groupBy({
    by: ['status'],
    where,
    _count: { _all: true },
  });
  const out: Record<string, number> = {};
  for (const s of Object.values(TaskStatus)) out[s] = 0;
  for (const r of rows) out[r.status] = r._count._all;
  return out;
}

/**
 * Flat id list for a single column. Used by the "Select all in column"
 * affordance so bulk operations (move / delete / re-priority) cover the
 * whole column even when only the first page of cards is loaded in the UI.
 * Honors the same visibility + filter rules as `listTasks`.
 */
export async function listTaskIds(
  projectId: string,
  viewer: { id?: string; role: UserRole; canViewAgents?: boolean | null },
  filters: any = {},
): Promise<string[]> {
  const where = await buildTaskWhere(projectId, viewer, filters);
  const rows = await prisma.task.findMany({
    where,
    orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

export async function getTask(
  taskId: string,
  viewer: { id?: string; role: UserRole; canViewAgents?: boolean | null },
) {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    include: {
      // 2026-05-22 product owner policy: include userType so the FE can mask
      // agent identities for CLIENT viewers (show "Internal team"
      // instead of e.g. Byte). Backwards-compat — additive field.
      assignee: { select: { id: true, name: true, userType: true } },
      driver: { select: { id: true, name: true, userType: true } },
      // Skill routing — the crew skill this task runs with (badge on the card).
      skill: { select: { id: true, name: true } },
      // userType added to creator/reviewer/reviewRequester (2026-06-01)
      // so agent identities can be masked for unauthorised viewers on
      // otherwise-visible (human-assigned) tasks.
      creator: { select: { id: true, name: true, userType: true } },
      reviewer: { select: { id: true, name: true, role: true, userType: true } },
      reviewRequester: { select: { id: true, name: true, userType: true } },
      project: { select: { id: true, name: true, slug: true } },
      sprint: { select: { id: true, name: true, number: true } },
      epic: { select: { id: true, title: true, color: true } },
      product: { select: { id: true, name: true, slug: true, color: true, icon: true } },
      _count: { select: { comments: { where: commentsVisibleTo(viewer) } } },
    },
  });

  if (!task) throw new NotFoundError('Task');
  // Per-project internal check so a CLIENT granted full access on this
  // project can open its internal (clientVisible=false) tasks.
  const canViewInternal = await canViewProjectInternal(viewer, task.projectId);
  if (!canViewInternal && !task.clientVisible) {
    throw new ForbiddenError('Access denied');
  }

  // 2026-06-01 — Agent visibility lockdown. A task assigned to an AI
  // agent is invisible to anyone off the allowlist — return NotFound
  // (not Forbidden) so we don't even confirm the task exists.
  const canSeeAgents = viewerCanSeeAgents(viewer);
  if (!canSeeAgents && task.assignee?.userType === 'AGENT') {
    throw new NotFoundError('Task');
  }

  // Mask any agent creator/reviewer on an otherwise-visible task.
  return {
    ...task,
    assignee: maskAgentActor(task.assignee, canSeeAgents),
    driver: maskAgentActor(task.driver, canSeeAgents),
    creator: maskAgentActor(task.creator, canSeeAgents),
    reviewer: maskAgentActor(task.reviewer, canSeeAgents),
    reviewRequester: maskAgentActor(task.reviewRequester, canSeeAgents),
  };
}


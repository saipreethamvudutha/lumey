/**
 * The human attention lane — one cross-task, prioritized queue of everything an
 * agent needs a human for right now. It unifies THREE sources into a single
 * list: PENDING clarifications (a question), PENDING approvals (a gated action),
 * and runs sitting in AWAITING_REVIEW (finished work waiting to be reviewed).
 *
 * Ordering is a reprioritization, not pure FIFO: an item on a P0 task outranks
 * an older item on a P3, because "what's most important" beats "what's oldest".
 * Within a priority band it falls back to oldest-waiting-first, so nothing
 * starves. The blocking kind also nudges urgency (a question/approval halts the
 * run; a review is work already banked), so a blocked run is seen before a
 * merely-finished one at the same priority.
 *
 * Visibility: runs are agent work, so the lane obeys the same rules as the rest
 * of the agent surface — only viewers allowed to see agents get items at all,
 * and then only for projects they can access (admins with `project.view_all` see
 * everything; everyone else is scoped to their project memberships). Enforced
 * server-side: an unauthorised caller gets an empty list, never a leaked run.
 */
import prisma from '../config/database';
import { checkPermission } from './rbac.service';
import { viewerCanSeeAgents } from '../lib/agentVisibility';
import { ApprovalStatus, ClarificationStatus, RunStatus, TaskPriority, type UserRole } from '@prisma/client';

export interface InboxViewer {
  readonly id: string;
  /** The viewer's tenant — every result is scoped to it, admins included. */
  readonly organizationId: string;
  readonly role: UserRole;
  readonly canViewAgents?: boolean | null;
}

/** One actionable item in the attention lane. */
export interface InboxItem {
  readonly kind: 'clarification' | 'approval' | 'review';
  /** The clarification/approval id (action endpoints take it); the runId for a review. */
  readonly id: string;
  readonly runId: string;
  readonly taskId: string;
  readonly taskNumber: number;
  readonly taskTitle: string;
  /** The task's priority — the primary driver of the lane's ordering. */
  readonly priority: TaskPriority;
  readonly projectId: string;
  readonly projectName: string;
  readonly projectSlug: string;
  /** Whose work it is. */
  readonly agent: { readonly id: string; readonly name: string; readonly ownerId: string | null };
  /** The question (clarification), action summary (approval), or run summary (review). */
  readonly prompt: string;
  /** Extra context (approval detail); null otherwise. */
  readonly detail: string | null;
  /** The gated tool for an approval (e.g. `open_pr`); null otherwise. */
  readonly action: string | null;
  /** When the agent started waiting (ISO) — the tiebreak within a priority band. */
  readonly waitingSince: string;
  /** The computed priority-weighted urgency (higher = attend sooner). */
  readonly urgency: number;
}

// Pull the run → task → project context every item needs, in one include.
const RUN_CONTEXT = {
  run: {
    select: {
      id: true,
      taskId: true,
      agent: { select: { id: true, name: true, agentProfile: { select: { ownerId: true } } } },
      task: {
        select: {
          taskNumber: true,
          title: true,
          priority: true,
          projectId: true,
          project: { select: { name: true, slug: true } },
        },
      },
    },
  },
} as const;

// Priority → rank (P0 most urgent). The lane orders by this first, so an item on
// a P0 task is attended before an older item on a lower-priority task.
const PRIORITY_RANK: Record<TaskPriority, number> = {
  [TaskPriority.P0]: 4,
  [TaskPriority.P1]: 3,
  [TaskPriority.P2]: 2,
  [TaskPriority.P3]: 1,
};

// A blocking item (the run is halted waiting) edges out a review (work already
// banked) at the same priority — the run can't make progress until you act.
const KIND_WEIGHT: Record<InboxItem['kind'], number> = {
  clarification: 2,
  approval: 2,
  review: 1,
};

const agentOf = (a: { id: string; name: string; agentProfile: { ownerId: string | null } | null } | undefined): InboxItem['agent'] =>
  ({ id: a?.id ?? '', name: a?.name ?? 'An agent', ownerId: a?.agentProfile?.ownerId ?? null });

/**
 * Priority-weighted urgency: priority dominates, kind breaks near-ties, and age
 * (minutes waited, log-damped so a very old low-priority item can't leapfrog a
 * fresh high-priority one) is the finest tiebreak. Higher = attend sooner.
 */
function urgencyOf(priority: TaskPriority, kind: InboxItem['kind'], waitingSince: string, now: number): number {
  const waitMinutes = Math.max(0, (now - Date.parse(waitingSince)) / 60_000);
  return PRIORITY_RANK[priority] * 1000 + KIND_WEIGHT[kind] * 100 + Math.log1p(waitMinutes);
}

/**
 * Every run awaiting this viewer's decision, oldest wait first. Empty for a
 * viewer who can't see agents, or who shares no project with any waiting run.
 */
export async function listInboxItems(viewer: InboxViewer): Promise<InboxItem[]> {
  if (!viewerCanSeeAgents(viewer)) return [];

  // Project scope: admins see all; everyone else only their memberships. Two
  // shapes of the same constraint: `runScope` reaches through the side-request
  // row's `run.task`; `reviewScope` sits directly on the AgentRun's `task`.
  // Tenancy first, ALWAYS: even a `project.view_all` admin only ever sees their
  // OWN org's runs (AgentRun carries a denormalized organizationId). Without
  // this an admin of org A would see org B's questions/approvals/reviews.
  const canViewAll = await checkPermission(viewer.role, 'project.view_all');
  let runScope: object = { run: { organizationId: viewer.organizationId } };
  let reviewScope: object = { organizationId: viewer.organizationId };
  if (!canViewAll) {
    const memberships = await prisma.projectMember.findMany({
      where: { userId: viewer.id },
      select: { projectId: true },
    });
    const projectIds = memberships.map((m) => m.projectId);
    if (projectIds.length === 0) return [];
    // Membership scope is strictly narrower than the org scope, so it subsumes it.
    runScope = { run: { organizationId: viewer.organizationId, task: { projectId: { in: projectIds } } } };
    reviewScope = { organizationId: viewer.organizationId, task: { projectId: { in: projectIds } } };
  }

  const [clarifications, approvals, reviews] = await Promise.all([
    prisma.runClarificationRequest.findMany({
      where: { status: ClarificationStatus.PENDING, ...runScope },
      include: RUN_CONTEXT,
      orderBy: { askedAt: 'asc' },
    }),
    prisma.runApprovalRequest.findMany({
      where: { status: ApprovalStatus.PENDING, ...runScope },
      include: RUN_CONTEXT,
      orderBy: { requestedAt: 'asc' },
    }),
    prisma.agentRun.findMany({
      where: { status: RunStatus.AWAITING_REVIEW, missionStepId: null, ...reviewScope },
      select: {
        id: true, taskId: true, summary: true, endedAt: true, updatedAt: true,
        agent: { select: { id: true, name: true, agentProfile: { select: { ownerId: true } } } },
        task: { select: { taskNumber: true, title: true, priority: true, projectId: true, project: { select: { name: true, slug: true } } } },
      },
      orderBy: { updatedAt: 'asc' },
    }),
  ]);

  const now = Date.now();
  const items: InboxItem[] = [
    ...clarifications.map((c): InboxItem => {
      const waitingSince = c.askedAt.toISOString();
      return {
        kind: 'clarification', id: c.id, runId: c.runId, taskId: c.run.taskId,
        taskNumber: c.run.task.taskNumber, taskTitle: c.run.task.title, priority: c.run.task.priority,
        projectId: c.run.task.projectId, projectName: c.run.task.project.name, projectSlug: c.run.task.project.slug, agent: agentOf(c.run.agent),
        prompt: c.question, detail: null, action: null, waitingSince,
        urgency: urgencyOf(c.run.task.priority, 'clarification', waitingSince, now),
      };
    }),
    ...approvals.map((a): InboxItem => {
      const waitingSince = a.requestedAt.toISOString();
      return {
        kind: 'approval', id: a.id, runId: a.runId, taskId: a.run.taskId,
        taskNumber: a.run.task.taskNumber, taskTitle: a.run.task.title, priority: a.run.task.priority,
        projectId: a.run.task.projectId, projectName: a.run.task.project.name, projectSlug: a.run.task.project.slug, agent: agentOf(a.run.agent),
        prompt: a.summary, detail: a.detail, action: a.action, waitingSince,
        urgency: urgencyOf(a.run.task.priority, 'approval', waitingSince, now),
      };
    }),
    ...reviews.map((r): InboxItem => {
      const waitingSince = (r.endedAt ?? r.updatedAt).toISOString();
      return {
        kind: 'review', id: r.id, runId: r.id, taskId: r.taskId,
        taskNumber: r.task.taskNumber, taskTitle: r.task.title, priority: r.task.priority,
        projectId: r.task.projectId, projectName: r.task.project.name, projectSlug: r.task.project.slug, agent: agentOf(r.agent),
        prompt: r.summary ?? 'Run complete — awaiting your review.', detail: null, action: 'review', waitingSince,
        urgency: urgencyOf(r.task.priority, 'review', waitingSince, now),
      };
    }),
  ];

  // Reprioritized ordering: highest urgency first (priority-weighted), with the
  // oldest wait breaking a tie — so importance leads, but nothing starves.
  items.sort((x, y) => y.urgency - x.urgency || x.waitingSince.localeCompare(y.waitingSince));
  return items;
}

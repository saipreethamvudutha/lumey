/**
 * Every card move goes through here, whoever makes it: a person on the board, a form, a merged
 * pull request, or an agent. The move and its record are one transaction, so there is no move
 * without a record of who, when, from where, and why.
 *
 * Agents may move a card only while a person allows it (AgentPolicy.canMoveCards), only one that
 * they are working on, and never to Done.
 */
import { CardMoveSource, Prisma, RunStatus, TaskStatus, UserRole, UserType } from '@prisma/client';
import prisma from '../config/database';
import { viewerCanSeeAgents, type AgentVisibilityViewer } from '../lib/agentVisibility';
import { logActivity } from './activity.service';
import { resolveEffectivePolicy } from './agentPolicy.service';
import { ForbiddenError } from '../utils/errors';
import { checkPermission } from './rbac.service';
import { assertLegalTransition, enforceAgentDoneGate, enforceDoneGate } from './task.gates';

export interface CardMove {
  taskId: string;
  from: TaskStatus;
  to: TaskStatus;
  actorId: string;
  source: CardMoveSource;
  reason?: string | null;
  runId?: string | null;
  missionId?: string | null;
}

/** Write the record. Call it in the transaction that changes the card's status. */
export async function recordCardMove(db: Prisma.TransactionClient, m: CardMove): Promise<void> {
  if (m.from === m.to) return;
  const actor = await db.user.findUnique({ where: { id: m.actorId }, select: { userType: true, agentProfile: { select: { ownerId: true } }, agentPolicy: { select: { canMoveCards: true } } } });
  // The last word on agents, whichever door they came through. Throwing undoes the move itself.
  // (A merge a person made on GitHub is recorded under a stand-in account, so it is not the agent's move.)
  if (actor?.userType === UserType.AGENT && m.source !== CardMoveSource.GITHUB) {
    if (m.to === TaskStatus.DONE) throw new ForbiddenError('Only a person moves a card to Done.');
    if (actor.agentPolicy?.canMoveCards === false) throw new ForbiddenError('This agent is not allowed to move cards.');
  }
  await db.taskStatusHistory.create({
    data: {
      taskId: m.taskId, fromStatus: m.from, toStatus: m.to, changedBy: m.actorId, source: m.source,
      actorType: actor?.userType ?? UserType.HUMAN,
      overseerId: actor?.agentProfile?.ownerId ?? null,
      reason: m.reason?.trim().slice(0, 1_000) || null,
      runId: m.runId ?? null, missionId: m.missionId ?? null,
    },
  });
}

/** Change the status and record it, unless the card moved in the meantime. */
async function relocate(m: CardMove, check?: (tx: Prisma.TransactionClient) => Promise<void>, more: Prisma.TaskUncheckedUpdateManyInput = {}): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await check?.(tx);
    const task = await tx.task.findUnique({ where: { id: m.taskId }, select: { projectId: true, title: true } });
    if (!task) return false;
    const last = await tx.task.aggregate({ where: { projectId: task.projectId, status: m.to }, _max: { sortOrder: true } });
    const { count } = await tx.task.updateMany({ where: { id: m.taskId, status: m.from }, data: { status: m.to, sortOrder: (last._max.sortOrder ?? 0) + 1, ...more } });
    if (!count) return false;
    await recordCardMove(tx, m);
    await logActivity({ userId: m.actorId, projectId: task.projectId, action: 'moved_task', targetType: 'task', targetId: m.taskId, details: { title: task.title, from: m.from, to: m.to, source: m.source } }, tx);
    return true;
  });
}

export type MoveOutcome = { moved: true } | { moved: false; why: string };

/** An agent moves the card it works on. The permission is read now, not when its run started. */
export async function moveCardAsAgent(m: Omit<CardMove, 'from' | 'actorId'> & { agentId: string }): Promise<MoveOutcome> {
  const { agentId, ...move } = m;
  if (m.to === TaskStatus.DONE) return { moved: false, why: 'Only a person moves a card to Done.' };
  const policy = await resolveEffectivePolicy(agentId);
  if (!policy.enabled || !policy.canMoveCards) return { moved: false, why: 'This agent is not allowed to move cards.' };
  const task = await prisma.task.findUnique({ where: { id: m.taskId }, select: { status: true } });
  if (!task) return { moved: false, why: 'The card no longer exists.' };
  if (task.status === m.to) return { moved: false, why: 'The card is already there.' };
  if (task.status === TaskStatus.DONE) return { moved: false, why: 'The card is done. Only a person can reopen it.' };
  try {
    assertLegalTransition(task.status, m.to);
  } catch (err) {
    return { moved: false, why: (err as Error).message };
  }
  // Finished work waits for the person who answers for this agent. A mission is decided on its own page.
  const overseer = m.to === TaskStatus.IN_REVIEW && !m.missionId ? (await prisma.agentProfile.findUnique({ where: { userId: agentId }, select: { ownerId: true } }))?.ownerId : null;
  const review = overseer ? { reviewerId: overseer, reviewRequestedAt: new Date(), reviewRequestedById: agentId } : {};
  return (await relocate({ ...move, from: task.status, actorId: agentId }, undefined, review)) ? { moved: true } : { moved: false, why: 'The card was moved by someone else just now.' };
}

const COLUMN: Record<TaskStatus, number> = { BACKLOG: 0, TODO: 1, IN_PROGRESS: 2, IN_REVIEW: 3, DONE: 4 };

/**
 * The card follows the work: to In Progress when it starts, to In Review when it is ready.
 * Only ever forward, and only for an agent that may move cards.
 */
export async function followWork(m: { taskId: string; runTo: RunStatus; agentId: string; runId?: string; missionId?: string }): Promise<MoveOutcome> {
  const to = m.runTo === RunStatus.RUNNING ? TaskStatus.IN_PROGRESS : m.runTo === RunStatus.AWAITING_REVIEW ? TaskStatus.IN_REVIEW : null;
  if (!to) return { moved: false, why: 'Nothing to follow.' };
  const task = await prisma.task.findUnique({ where: { id: m.taskId }, select: { status: true } });
  if (!task || COLUMN[to] <= COLUMN[task.status]) return { moved: false, why: 'The card is already there or further.' };
  // Once per run. An agent that put its card back must not see it pulled forward again.
  if (to === TaskStatus.IN_PROGRESS && m.runId && (await prisma.taskStatusHistory.findFirst({ where: { taskId: m.taskId, runId: m.runId }, select: { id: true } }))) return { moved: false, why: 'This run already moved the card.' };
  return moveCardAsAgent({
    taskId: m.taskId, to, agentId: m.agentId, runId: m.runId, missionId: m.missionId,
    source: m.missionId ? CardMoveSource.MISSION : CardMoveSource.RUN,
    reason: to === TaskStatus.IN_PROGRESS ? 'Work started.' : 'The work is ready for a person to review.',
  });
}

/** A person accepted finished work: close its card, unless the card's own checks are still open. */
export async function closeCard({ role, ...m }: { taskId: string; actorId: string; role: UserRole; missionId?: string; reason: string }): Promise<MoveOutcome> {
  const task = await prisma.task.findUnique({ where: { id: m.taskId }, select: { status: true } });
  if (!task) return { moved: false, why: 'The card no longer exists.' };
  if (task.status === TaskStatus.DONE) return { moved: false, why: 'The card is already done.' };
  let why = 'The card was moved by someone else just now.';
  try {
    await enforceAgentDoneGate(TaskStatus.DONE, { userType: UserType.HUMAN, role });
    // The person moves it by deciding, so a card still in Backlog may go straight to Done.
    const moved = await relocate({ ...m, from: task.status, to: TaskStatus.DONE, source: CardMoveSource.MISSION }, async (tx) => {
      const fresh = await tx.task.findUnique({ where: { id: m.taskId }, select: { acceptanceCriteria: true } });
      enforceDoneGate({ acceptanceCriteria: fresh?.acceptanceCriteria }, TaskStatus.DONE);
    });
    if (moved) return { moved: true };
  } catch (err) {
    why = (err as Error).message;
  }
  return { moved: false, why };
}

// ─── Reading the record ───

const MOVE_SELECT = {
  id: true, taskId: true, fromStatus: true, toStatus: true, changedAt: true, actorType: true, source: true, reason: true, runId: true, missionId: true, overseerId: true,
  user: { select: { id: true, name: true, agentProfile: { select: { character: true, color: true } } } },
  task: { select: { title: true, taskNumber: true, projectId: true, project: { select: { name: true, slug: true } } } },
} as const;

type MoveRow = Prisma.TaskStatusHistoryGetPayload<{ select: typeof MOVE_SELECT }>;

async function present(rows: MoveRow[], canSeeAgents: boolean) {
  const overseers = canSeeAgents ? [...new Set(rows.flatMap((r) => (r.overseerId ? [r.overseerId] : [])))] : [];
  const names = new Map((overseers.length ? await prisma.user.findMany({ where: { id: { in: overseers } }, select: { id: true, name: true } }) : []).map((u) => [u.id, u.name]));
  return rows.map(({ user, task, overseerId, actorType, runId, missionId, reason, source, ...r }) => {
    // Someone who may not see agents learns that the card moved, not that an agent did it.
    const hidden = actorType === UserType.AGENT && !canSeeAgents;
    const quiet = hidden || (!canSeeAgents && missionId !== null);
    return {
      ...r,
      task: { id: r.taskId, title: task.title, taskNumber: task.taskNumber, projectId: task.projectId, projectName: task.project.name, projectSlug: task.project.slug },
      actor: hidden ? null : { id: user.id, name: user.name, type: actorType, character: user.agentProfile?.character ?? null, color: user.agentProfile?.color ?? null },
      overseer: overseerId && names.has(overseerId) ? { id: overseerId, name: names.get(overseerId)! } : null,
      source: quiet ? null : source,
      reason: quiet ? null : reason,
      runId: canSeeAgents ? runId : null,
      missionId: canSeeAgents ? missionId : null,
    };
  });
}
export type CardMoveView = Awaited<ReturnType<typeof present>>[number];

/** One card's whole path, oldest first. The caller has checked access to the card. */
export async function listTaskMoves(taskId: string, viewer: AgentVisibilityViewer): Promise<CardMoveView[]> {
  const rows = await prisma.taskStatusHistory.findMany({ where: { taskId }, orderBy: [{ changedAt: 'asc' }, { id: 'asc' }], select: MOVE_SELECT, take: 500 });
  return present(rows, viewerCanSeeAgents(viewer));
}

export interface MoveFilter {
  projectId?: string;
  actorId?: string;
  overseerId?: string;
  by?: 'HUMAN' | 'AGENT';
  source?: CardMoveSource;
  since?: Date;
  /** Id of the last move already shown. */
  after?: string;
  limit?: number;
}

/** The board log: moves on every project this person may open, newest first. */
export async function listMoves(viewer: { id: string; role: UserRole; organizationId: string; canViewAgents?: boolean | null }, f: MoveFilter = {}) {
  if (viewer.role === UserRole.CLIENT) return { moves: [] as CardMoveView[], next: null };
  const canSee = viewerCanSeeAgents(viewer);
  const all = await checkPermission(viewer.role, 'project.view_all');
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 200);
  // Agents' own cards are hidden from people who may not see agents, so their moves are too.
  const hide: Prisma.TaskStatusHistoryWhereInput = canSee ? {} : { actorType: UserType.HUMAN, task: { NOT: { assignee: { is: { userType: UserType.AGENT } } } } };
  const rows = await prisma.taskStatusHistory.findMany({
    where: {
      AND: [
        { task: { ...(f.projectId ? { projectId: f.projectId } : {}), project: { organizationId: viewer.organizationId, ...(all ? {} : { members: { some: { userId: viewer.id } } }) } } },
        hide,
        { ...(f.actorId ? { changedBy: f.actorId } : {}), ...(f.overseerId ? { overseerId: f.overseerId } : {}), ...(f.by ? { actorType: f.by } : {}), ...(f.source ? { source: f.source } : {}), ...(f.since ? { changedAt: { gte: f.since } } : {}) },
      ],
    },
    orderBy: [{ changedAt: 'desc' }, { id: 'desc' }], select: MOVE_SELECT, take: limit + 1, ...(f.after ? { cursor: { id: f.after }, skip: 1 } : {}),
  });
  const page = rows.slice(0, limit);
  return { moves: await present(page, canSee), next: rows.length > limit ? page[page.length - 1].id : null };
}

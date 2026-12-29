/** Who may see a mission, and the one safe way to change its status. */
import { MissionStatus, type Mission, type Prisma, type User } from '@prisma/client';
import prisma from '../../config/database';
import { ConflictError, NotFoundError } from '../../utils/errors';
import { checkPermission } from '../../services/rbac.service';

export type Viewer = Pick<User, 'id' | 'role' | 'organizationId'>;

/** Same answer for a project that is not yours and one that does not exist. */
export async function assertProjectAccess(viewer: Viewer, projectId: string): Promise<void> {
  const project = await prisma.project.findFirst({ where: { id: projectId, organizationId: viewer.organizationId }, select: { id: true } });
  if (!project || viewer.role === 'CLIENT') throw new NotFoundError('Project');
  if (await checkPermission(viewer.role, 'project.view_all')) return;
  const member = await prisma.projectMember.findUnique({ where: { userId_projectId: { userId: viewer.id, projectId } }, select: { userId: true } });
  if (!member) throw new NotFoundError('Project');
}

export async function owned(viewer: Viewer, id: string): Promise<Mission> {
  const m = await prisma.mission.findFirst({ where: { id, organizationId: viewer.organizationId } });
  if (!m) throw new NotFoundError('Mission');
  await assertProjectAccess(viewer, m.projectId).catch((err: unknown) => {
    // Only a real "no" may read as "not found". An outage must not look like lost work.
    throw err instanceof NotFoundError ? new NotFoundError('Mission') : err;
  });
  return m;
}

export function mustBe(m: Mission, allowed: MissionStatus[], what: string): void {
  if (!allowed.includes(m.status)) throw new ConflictError(`You cannot ${what} this mission now: it is ${m.status.toLowerCase().replaceAll('_', ' ')}.`);
}

/** States in which the team can do nothing until a person does something. */
const WAITS: ReadonlySet<MissionStatus> = new Set([MissionStatus.PLAN_READY, MissionStatus.PAUSED, MissionStatus.BLOCKED, MissionStatus.AWAITING_REVIEW]);

/** The time limit is for the team's work. Time spent waiting for a person moves the start along. A waiting mission is not written to, so `updatedAt` is when it began to wait. */
export const withoutWaiting = (m: Pick<Mission, 'status' | 'startedAt' | 'updatedAt'>, now = Date.now()): { startedAt?: Date } =>
  m.startedAt && WAITS.has(m.status) ? { startedAt: new Date(m.startedAt.getTime() + Math.max(0, now - m.updatedAt.getTime())) } : {};

export async function change(m: Mission, status: MissionStatus, data: Prisma.MissionUncheckedUpdateManyInput = {}): Promise<void> {
  const { count } = await prisma.mission.updateMany({ where: { id: m.id, status: m.status }, data: { status, blockedReason: null, ...withoutWaiting(m), ...data } });
  if (!count) throw new ConflictError('The mission changed in the meantime. Look again and retry.');
}

/** How a person signs a commit. Their sign-in address stays private: a repository may be public. */
export async function authorOf(userId: string): Promise<{ name: string; email: string }> {
  const u = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { name: true } });
  return { name: u.name.replace(/[<>\n\r]/g, '').trim() || 'Someone', email: `${userId.slice(0, 8)}@people.lumey.local` };
}

/** Agents answer to a person. This tells that person when one of theirs needs them. */
import { UserRole } from '@prisma/client';
import prisma from '../config/database';
import { viewerCanSeeAgents } from '../lib/agentVisibility';
import { createNotification } from './notification.service';
import { checkPermission } from './rbac.service';

export interface AgentNews {
  agentId: string;
  projectId: string;
  type: 'agent_needs_you' | 'agent_run_failed' | 'agent_work_ready' | 'agent_replied' | 'skill_suggested';
  title: string;
  body?: string;
  link: string;
  runId?: string | null;
  /** Others to tell: who asked for the work, or who the agent answers. */
  alsoTell?: string | readonly string[] | null;
}

/** Only people who may see agents and open the project are told. */
export async function tellOverseer(news: AgentNews): Promise<void> {
  const profile = await prisma.agentProfile.findUnique({ where: { userId: news.agentId }, select: { ownerId: true } });
  const ids = [...new Set([profile?.ownerId, news.alsoTell].flat().filter((x): x is string => !!x))];
  if (!ids.length) return;
  const people = await prisma.user.findMany({
    where: { id: { in: ids }, isActive: true, userType: 'HUMAN', role: { not: UserRole.CLIENT }, organization: { projects: { some: { id: news.projectId } } } },
    select: { id: true, role: true, canViewAgents: true, projectMemberships: { where: { projectId: news.projectId }, select: { userId: true } } },
  });
  for (const p of people) {
    if (!viewerCanSeeAgents(p)) continue;
    if (!p.projectMemberships.length && !(await checkPermission(p.role, 'project.view_all'))) continue;
    await createNotification({ userId: p.id, type: news.type, title: news.title.slice(0, 200), body: news.body?.slice(0, 500), link: news.link, ...(news.runId ? { runId: news.runId } : {}) });
  }
}

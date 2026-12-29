/** The agents of an organization: who they are, what they may do, and what they are doing right now. */
import { randomBytes, randomUUID } from 'node:crypto';
import { AgentSpecialty, MissionStatus, Prisma, RunStatus, UserRole, type User } from '@prisma/client';
import prisma from '../../config/database';
import { hashPassword } from '../../utils/password';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors';
import { logActivity } from '../../services/activity.service';
import { resolveEffectivePolicy, upsertAgentPolicy, type AgentPolicyInput } from '../../services/agentPolicy.service';
import { setAgentSkills } from '../../services/agentSkill.service';
import { listMoves } from '../../services/cardMoves';
import { createNotification } from '../../services/notification.service';
import { listInboxItems } from '../../services/runInbox.service';
import { assertModelChoice, type ModelRef } from '../agent-runtime/modelChoice';
import { stopAgentRuns } from '../agent-runtime/runOrchestrator';
import { listMissions } from './missions.service';
import { LUMEYS, STARTER_TEAM } from './lumeys';

const AGENT_HOST = 'agents.lumey.local';

/** The hash of a password that is thrown away: nobody can sign in with it. */
const unusablePassword = (): Promise<string> => hashPassword(randomBytes(32).toString('hex'));

function agentAccount(organizationId: string, name: string, slug: string, title: string, passwordHash: string): Prisma.UserUncheckedCreateInput {
  return {
    organizationId,
    name,
    email: `${slug}.${organizationId.slice(0, 8)}@${AGENT_HOST}`,
    passwordHash,
    role: UserRole.ENGINEER,
    userType: 'AGENT',
    agentRole: title,
    agentActive: true,
  };
}

/** Create the built-in agents an organization lacks. Never changes one that exists. */
export async function ensureLumeys(organizationId: string): Promise<number> {
  const existing = new Set((await prisma.agentProfile.findMany({ where: { organizationId }, select: { slug: true } })).map((p) => p.slug));
  // Only a workspace that never had them: someone may have deleted one on purpose.
  if (existing.size > 0) return 0;
  const ids = new Map<string, string>();
  const password = await unusablePassword();
  const accounts = LUMEYS.map((l) => agentAccount(organizationId, l.name, l.slug, l.title, password));
  try {
    await prisma.$transaction(async (tx) => {
      for (const [i, l] of LUMEYS.entries()) {
        const user = await tx.user.create({
          data: {
            ...accounts[i],
            agentPolicy: { create: { allowedTools: [...l.tools] } },
            agentProfile: {
              create: {
                organizationId, slug: l.slug, character: l.slug, color: l.color, title: l.title, tagline: l.tagline,
                personality: l.personality, specialty: l.specialty, skills: [...l.skills], builtIn: true,
              },
            },
          } as Prisma.UserUncheckedCreateInput,
        });
        ids.set(l.slug, user.id);
      }
      await tx.agentTeam.create({
        data: {
          organizationId, name: STARTER_TEAM.name, description: STARTER_TEAM.description,
          members: { create: STARTER_TEAM.members.map((slug, i) => ({ agentId: ids.get(slug)!, isLead: i === 0 })) },
        },
      });
    });
  } catch (err) {
    // Two servers starting together: the other one created them.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return 0;
    throw err;
  }
  return LUMEYS.length;
}

export async function ensureLumeysEverywhere(): Promise<void> {
  for (const { id } of await prisma.organization.findMany({ select: { id: true } })) await ensureLumeys(id);
}

export type AgentState = 'idle' | 'thinking' | 'working' | 'collaborating' | 'blocked' | 'reviewing' | 'completed' | 'failed' | 'sleeping' | 'waiting';

export interface AgentActivity {
  readonly state: AgentState;
  /** What it is doing, in words. */
  readonly headline: string;
  /** The tool in use, when working. */
  readonly tool?: string;
  /** Why it failed or what it is waiting for. */
  readonly detail?: string;
  readonly since: string | null;
  readonly runId?: string;
  readonly taskId?: string;
  readonly missionId?: string;
  /** Teammates running on the same mission at this moment. */
  readonly with: string[];
}

interface RunView {
  id: string; taskId: string; agentId: string; status: RunStatus; activity: string | null; activityAt: Date | null; error: string | null;
  updatedAt: Date; endedAt: Date | null; startedAt: Date | null;
  missionStep: { kind: string; title: string; missionId: string } | null;
  task: { title: string };
}

const CELEBRATE_MS = 2 * 60_000;
const SHOW_FAILURE_MS = 30 * 60_000;
const SLEEP_AFTER_MS = 30 * 60_000;

const TOOL_WORDS: Record<string, string> = {
  read_file: 'Reading a file', list_dir: 'Looking around the project', grep: 'Searching the code', write_file: 'Writing a file', edit_file: 'Editing a file',
  bash: 'Running a command', run_tests: 'Running the tests', git_commit: 'Saving a commit', open_pr: 'Opening a pull request', ask_human: 'Asking you a question',
  delegate: 'Handing out work', create_task: 'Filing a task', move_card: 'Moving its card',
};

function toolWords(tool: string): string {
  if (TOOL_WORDS[tool]) return TOOL_WORDS[tool];
  const mcp = /^mcp__([^_].*?)__(.+)$/.exec(tool);
  return mcp ? `Using ${mcp[2]} from ${mcp[1]}` : `Using ${tool}`;
}

const JUST_NOW_MS = 4_000;

/** Pure: what one agent is doing, from its own run rows. Nothing here is guessed or timed for show. */
export function deriveActivity(input: {
  enabled: boolean;
  live: readonly RunView[];
  last: RunView | null;
  leads: readonly { missionId: string; goal: string; blocked: boolean; since: Date; peers: string[] }[];
  createdAt: Date;
  peersOf: (missionId: string) => string[];
  now?: Date;
}): AgentActivity {
  const now = (input.now ?? new Date()).getTime();
  const { live, last } = input;
  if (!input.enabled) return { state: 'sleeping', headline: 'Switched off', since: null, with: [] };

  const pick = (s: RunStatus[]) => live.find((r) => s.includes(r.status));
  const base = (r: RunView, since: Date | null) => ({
    since: since?.toISOString() ?? null, runId: r.id, taskId: r.taskId, ...(r.missionStep ? { missionId: r.missionStep.missionId } : {}),
    with: r.missionStep ? input.peersOf(r.missionStep.missionId) : [],
  });
  const about = (r: RunView) => r.missionStep?.title ?? r.task.title;

  const stuck = pick([RunStatus.AWAITING_INPUT, RunStatus.BLOCKED]);
  if (stuck) return { ...base(stuck, stuck.updatedAt), state: 'blocked', headline: 'Needs your help', detail: about(stuck) };

  const running = pick([RunStatus.RUNNING]);
  if (running) {
    // `after:` is a tool that just finished; it stays in view for a moment, then the agent is thinking again.
    const recent = !!running.activityAt && now - running.activityAt.getTime() < JUST_NOW_MS;
    const tool = /^tool:/.test(running.activity ?? '') || (recent && /^after:/.test(running.activity ?? '')) ? running.activity!.replace(/^\w+:/, '') : undefined;
    const b = base(running, running.activityAt ?? running.startedAt);
    if (running.missionStep?.kind === 'REVIEW') return { ...b, state: 'reviewing', headline: `Reviewing: ${about(running)}` };
    if (tool) return { ...b, state: 'working', headline: toolWords(tool), tool, detail: about(running) };
    return { ...b, state: 'thinking', headline: running.missionStep?.kind === 'PLAN' ? 'Planning the work' : 'Thinking', detail: about(running) };
  }
  const paused = pick([RunStatus.PAUSED]);
  if (paused) return { ...base(paused, paused.updatedAt), state: 'waiting', headline: 'Paused', detail: about(paused) };
  const queued = pick([RunStatus.QUEUED]);
  if (queued) return { ...base(queued, queued.updatedAt), state: 'waiting', headline: 'Next in line', detail: about(queued) };

  const lead = input.leads[0];
  if (lead) {
    return {
      state: lead.blocked ? 'blocked' : 'collaborating', headline: lead.blocked ? 'The mission needs your help' : 'Keeping the mission on track',
      detail: lead.goal, since: lead.since.toISOString(), missionId: lead.missionId, with: lead.peers,
    };
  }

  if (last) {
    const at = last.endedAt ?? last.updatedAt;
    const age = now - at.getTime();
    if (last.status === RunStatus.FAILED && age < SHOW_FAILURE_MS) {
      return { ...base(last, at), with: [], state: 'failed', headline: 'Could not finish', detail: last.error ?? 'No reason was recorded.' };
    }
    if ((last.status === RunStatus.SUCCEEDED || last.status === RunStatus.AWAITING_REVIEW) && age < CELEBRATE_MS) {
      return { ...base(last, at), with: [], state: 'completed', headline: 'Finished', detail: about(last) };
    }
    if (age < SLEEP_AFTER_MS) return { state: 'idle', headline: 'Ready for work', since: at.toISOString(), with: [] };
    return { state: 'sleeping', headline: 'Resting', since: at.toISOString(), with: [] };
  }
  const fresh = now - input.createdAt.getTime() < SLEEP_AFTER_MS;
  return { state: fresh ? 'idle' : 'sleeping', headline: fresh ? 'Ready for work' : 'Resting', since: null, with: [] };
}

const LIVE: RunStatus[] = [RunStatus.QUEUED, RunStatus.RUNNING, RunStatus.PAUSED, RunStatus.AWAITING_INPUT, RunStatus.BLOCKED];
const RUN_VIEW = {
  id: true, taskId: true, agentId: true, status: true, activity: true, activityAt: true, error: true, updatedAt: true, endedAt: true, startedAt: true,
  missionStep: { select: { kind: true, title: true, missionId: true } },
  task: { select: { title: true } },
} as const;

const AGENT_VIEW = {
  id: true, name: true, agentActive: true, isActive: true, createdAt: true, organizationId: true,
  agentProfile: { include: { owner: { select: { id: true, name: true } } } },
  agentPolicy: { select: { enabled: true, allowedTools: true, maxRunTokens: true, maxRunSteps: true, model: true, modelTier: true, canMoveCards: true, autonomous: true, maxDailyTokens: true } },
  attachedSkills: { orderBy: { createdAt: 'asc' }, select: { skill: { select: { id: true, name: true, enabled: true } } } },
} as const;

type AgentRow = Prisma.UserGetPayload<{ select: typeof AGENT_VIEW }>;

function view(a: AgentRow, activity: AgentActivity, totals: { runs: number; tokens: number }) {
  const p = a.agentProfile;
  const policy = a.agentPolicy;
  return {
    id: a.id,
    name: a.name,
    slug: p?.slug ?? null,
    character: p?.character ?? 'byte',
    color: p?.color ?? '#64748b',
    title: p?.title ?? 'Agent',
    tagline: p?.tagline ?? '',
    personality: p?.personality ?? '',
    specialty: p?.specialty ?? AgentSpecialty.ENGINEERING,
    skills: p?.skills ?? [],
    mcpServerIds: p?.mcpServerIds ?? [],
    builtIn: p?.builtIn ?? false,
    enabled: a.isActive && a.agentActive && (policy?.enabled ?? true),
    allowedTools: Array.isArray(policy?.allowedTools) ? (policy.allowedTools as string[]) : null,
    maxRunTokens: policy?.maxRunTokens ?? null,
    maxRunSteps: policy?.maxRunSteps ?? null,
    model: policy?.model ?? null,
    modelTier: policy?.modelTier ?? null,
    canMoveCards: policy?.canMoveCards ?? true,
    autonomous: policy?.autonomous ?? false,
    maxDailyTokens: policy?.maxDailyTokens ?? null,
    owner: p?.owner ?? null,
    attachedSkills: a.attachedSkills.map((x) => x.skill),
    activity,
    totals,
  };
}
export type AgentView = ReturnType<typeof view>;

export async function listAgents(organizationId: string): Promise<AgentView[]> {
  const agents = await prisma.user.findMany({
    where: { organizationId, userType: 'AGENT', agentProfile: { isNot: null } },
    select: AGENT_VIEW,
    orderBy: { createdAt: 'asc' },
  });
  const ids = agents.map((a) => a.id);
  const [live, lasts, missions, totals] = await Promise.all([
    prisma.agentRun.findMany({ where: { organizationId, agentId: { in: ids }, status: { in: LIVE } }, select: RUN_VIEW, orderBy: { updatedAt: 'desc' } }),
    prisma.agentRun.findMany({ where: { organizationId, agentId: { in: ids }, status: { notIn: LIVE } }, select: RUN_VIEW, distinct: ['agentId'], orderBy: [{ agentId: 'asc' }, { updatedAt: 'desc' }] }),
    prisma.mission.findMany({
      where: { organizationId, status: { in: [MissionStatus.PLANNING, MissionStatus.RUNNING, MissionStatus.BLOCKED] } },
      select: { id: true, goal: true, status: true, crew: true, startedAt: true, createdAt: true },
    }),
    prisma.agentRun.groupBy({ by: ['agentId'], where: { organizationId, agentId: { in: ids } }, _count: true, _sum: { totalTokens: true } }),
  ]);
  const peers = (missionId: string, me: string) =>
    [...new Set(live.filter((r) => r.status === RunStatus.RUNNING && r.missionStep?.missionId === missionId && r.agentId !== me).map((r) => r.agentId))];

  return agents.map((a) => {
    const t = totals.find((x) => x.agentId === a.id);
    const activity = deriveActivity({
      enabled: a.isActive && a.agentActive && (a.agentPolicy?.enabled ?? true),
      live: live.filter((r) => r.agentId === a.id),
      last: lasts.find((r) => r.agentId === a.id) ?? null,
      leads: missions
        .filter((m) => (m.crew as unknown as { agentId: string; isLead: boolean }[]).some((c) => c.agentId === a.id && c.isLead))
        .map((m) => ({ missionId: m.id, goal: m.goal, blocked: m.status === MissionStatus.BLOCKED, since: m.startedAt ?? m.createdAt, peers: peers(m.id, a.id) })),
      createdAt: a.createdAt,
      peersOf: (missionId) => peers(missionId, a.id),
    });
    return view(a, activity, { runs: t?._count ?? 0, tokens: t?._sum.totalTokens ?? 0 });
  });
}

export async function getAgent(organizationId: string, id: string): Promise<AgentView> {
  const agent = (await listAgents(organizationId)).find((a) => a.id === id);
  if (!agent) throw new NotFoundError('Agent');
  return agent;
}

export interface AgentInput {
  name?: string;
  character?: string;
  color?: string;
  title?: string;
  tagline?: string;
  personality?: string;
  specialty?: AgentSpecialty;
  skills?: string[];
  mcpServerIds?: string[];
  policy?: Pick<AgentPolicyInput, 'enabled' | 'allowedTools' | 'maxRunTokens' | 'maxRunSteps' | 'model' | 'modelTier' | 'canMoveCards' | 'autonomous' | 'maxDailyTokens'>;
}

async function assertServersInOrg(organizationId: string, ids: readonly string[] | undefined): Promise<void> {
  if (!ids?.length) return;
  const found = await prisma.mcpServer.count({ where: { organizationId, id: { in: [...ids] } } });
  if (found !== new Set(ids).size) throw new ValidationError('One of the chosen MCP servers does not exist.');
}

function profileData(input: AgentInput) {
  const { name: _name, policy: _policy, ...profile } = input;
  return Object.fromEntries(Object.entries(profile).filter(([, v]) => v !== undefined));
}

export async function createAgent(organizationId: string, input: AgentInput & { name: string }, actorId: string): Promise<AgentView> {
  await assertServersInOrg(organizationId, input.mcpServerIds);
  const slug = `${input.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'agent'}-${randomUUID().slice(0, 6)}`;
  const title = input.title ?? 'Agent';
  const user = await prisma.user.create({
    data: {
      ...agentAccount(organizationId, input.name, slug, title, await unusablePassword()),
      agentProfile: { create: { organizationId, slug, character: 'byte', color: '#64748b', title, ...profileData(input) } },
    } as Prisma.UserUncheckedCreateInput,
  });
  // A new agent starts able to read and nothing else, unless its maker says otherwise.
  await upsertAgentPolicy(user.id, { allowedTools: ['read_file', 'list_dir', 'grep', 'ask_human'], canMoveCards: false, ...input.policy }, actorId);
  return getAgent(organizationId, user.id);
}

export async function updateAgent(organizationId: string, id: string, input: AgentInput, actorId: string): Promise<AgentView> {
  const agent = await prisma.user.findFirst({ where: { id, organizationId, userType: 'AGENT', agentProfile: { isNot: null } }, select: { id: true } });
  if (!agent) throw new NotFoundError('Agent');
  await assertServersInOrg(organizationId, input.mcpServerIds);
  await prisma.user.update({
    where: { id },
    data: {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.title !== undefined ? { agentRole: input.title } : {}),
      agentProfile: { update: profileData(input) },
    },
  });
  if (input.policy) {
    const policy = await upsertAgentPolicy(id, input.policy, actorId);
    // Off means now, not after the current run.
    if (!policy.enabled) await stopAgentRuns(id);
  }
  await logActivity({ userId: actorId, action: 'updated_agent', targetType: 'user', targetId: id, details: { changes: [...Object.keys(profileData(input)), ...(input.name !== undefined ? ['name'] : []), ...Object.keys(input.policy ?? {})] } });
  return getAgent(organizationId, id);
}

/** Remove an agent that never worked; one with history is switched off instead, so the record stays whole. */
export async function removeAgent(organizationId: string, id: string, actorId: string): Promise<{ removed: boolean }> {
  const agent = await prisma.user.findFirst({ where: { id, organizationId, userType: 'AGENT', agentProfile: { isNot: null } }, select: { _count: { select: { agentRuns: true, missionSteps: true } } } });
  if (!agent) throw new NotFoundError('Agent');
  if (agent._count.agentRuns + agent._count.missionSteps > 0) {
    await upsertAgentPolicy(id, { enabled: false }, actorId);
    await stopAgentRuns(id);
    return { removed: false };
  }
  await prisma.user.delete({ where: { id } });
  return { removed: true };
}

// ─── Oversight ───

/** People who can oversee agents: anyone on the staff. */
const STAFF: UserRole[] = [UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.PRODUCT_MANAGER, UserRole.ENGINEER, UserRole.TESTING];

export async function listOverseers(organizationId: string) {
  return prisma.user.findMany({ where: { organizationId, userType: 'HUMAN', isActive: true, role: { in: STAFF } }, select: { id: true, name: true, role: true }, orderBy: { name: 'asc' } });
}

async function agentWithOwner(organizationId: string, id: string) {
  const agent = await prisma.user.findFirst({ where: { id, organizationId, userType: 'AGENT', agentProfile: { isNot: null } }, select: { id: true, name: true, agentProfile: { select: { ownerId: true } } } });
  if (!agent) throw new NotFoundError('Agent');
  return agent;
}

/** Give an agent to a person, or to nobody. That person can then see what agents do, in the projects they belong to. */
export async function setOwner(organizationId: string, id: string, ownerId: string | null, actorId: string): Promise<AgentView> {
  const agent = await agentWithOwner(organizationId, id);
  if (ownerId && !(await listOverseers(organizationId)).some((p) => p.id === ownerId)) throw new ValidationError('That person cannot oversee agents here.');
  await prisma.$transaction(async (tx) => {
    await tx.agentProfile.update({ where: { userId: id }, data: { ownerId } });
    // Nobody can answer for work they are not shown.
    if (ownerId) await tx.user.update({ where: { id: ownerId }, data: { canViewAgents: true } });
    await logActivity({ userId: actorId, action: 'set_agent_overseer', targetType: 'user', targetId: id, details: { agent: agent.name, from: agent.agentProfile?.ownerId ?? null, to: ownerId } }, tx);
  });
  if (ownerId && ownerId !== actorId && ownerId !== agent.agentProfile?.ownerId) {
    await createNotification({ userId: ownerId, type: 'agent_assigned', title: `You now oversee ${agent.name}`, body: 'You can pick its model and skills, and you hear when it needs you.', link: '/my-agents' }).catch(() => undefined);
  }
  return getAgent(organizationId, id);
}

export interface AgentSettings {
  /** null = the workspace's default model. */
  model?: ModelRef | null;
  skillIds?: string[];
  canMoveCards?: boolean;
  autonomous?: boolean;
  enabled?: boolean;
}

/**
 * What the person who oversees an agent can change themselves: its model, its skills, and whether it
 * may move its own card. Starting work unasked and coming back on duty need the top role.
 */
export async function setAgentSettings(viewer: { id: string; role: UserRole; organizationId: string }, id: string, input: AgentSettings): Promise<AgentView> {
  const agent = await agentWithOwner(viewer.organizationId, id);
  const top = viewer.role === UserRole.SUPER_ADMIN;
  if (!top && agent.agentProfile?.ownerId !== viewer.id) throw new ForbiddenError(`Only the person who oversees ${agent.name} can change this.`);
  const now = await resolveEffectivePolicy(id);
  if (!top && input.autonomous && !now.autonomous) throw new ForbiddenError('Only a super admin can let an agent start work by itself.');
  if (!top && input.enabled && !now.enabled) throw new ForbiddenError('Only a super admin can switch an agent back on.');
  if (input.model) await assertModelChoice(viewer, input.model);
  if (input.skillIds) await setAgentSkills(viewer.organizationId, id, input.skillIds, viewer.id);
  const policy = {
    ...(input.model !== undefined ? { model: input.model?.name ?? null, modelTier: input.model?.tier ?? null } : {}),
    ...(input.canMoveCards !== undefined ? { canMoveCards: input.canMoveCards } : {}),
    ...(input.autonomous !== undefined ? { autonomous: input.autonomous } : {}),
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
  };
  if (Object.keys(policy).length) {
    const saved = await upsertAgentPolicy(id, policy, viewer.id);
    if (!saved.enabled) await stopAgentRuns(id);
  }
  await logActivity({ userId: viewer.id, action: 'changed_agent_settings', targetType: 'user', targetId: id, details: { agent: agent.name, ...input } });
  return getAgent(viewer.organizationId, id);
}

const NEEDS_A_PERSON: MissionStatus[] = [MissionStatus.BLOCKED, MissionStatus.PLAN_READY, MissionStatus.AWAITING_REVIEW];

/** Everything one person needs to oversee their agents: who they are, what waits, and what they moved. */
export async function getOversight(viewer: User) {
  const [agents, inbox, missions, moved] = await Promise.all([listAgents(viewer.organizationId), listInboxItems(viewer), listMissions(viewer, { limit: 100 }), listMoves(viewer, { overseerId: viewer.id, limit: 20 })]);
  const mine = agents.filter((a) => a.owner?.id === viewer.id);
  const ids = new Set(mine.map((a) => a.id));
  return {
    agents: mine,
    waiting: inbox.filter((i) => ids.has(i.agent.id)),
    missions: missions.filter((m) => NEEDS_A_PERSON.includes(m.status) && (m.createdById === viewer.id || (m.crew as unknown as { agentId: string }[]).some((c) => ids.has(c.agentId)))),
    moves: moved.moves,
  };
}

// ─── Teams ───

const TEAM_INCLUDE = { members: { select: { agentId: true, isLead: true } } } as const;

export async function listTeams(organizationId: string) {
  return prisma.agentTeam.findMany({ where: { organizationId }, include: TEAM_INCLUDE, orderBy: { createdAt: 'asc' } });
}

export interface TeamInput {
  name: string;
  description?: string;
  memberIds: string[];
  leadId: string;
}

async function checkMembers(organizationId: string, input: Pick<TeamInput, 'memberIds' | 'leadId'>) {
  const ids = [...new Set(input.memberIds)];
  if (!ids.includes(input.leadId)) throw new ValidationError('The lead must be one of the members.');
  const found = await prisma.user.count({ where: { id: { in: ids }, organizationId, userType: 'AGENT', agentProfile: { isNot: null } } });
  if (found !== ids.length) throw new ValidationError('One of the members is not an agent in this workspace.');
  return ids.map((agentId) => ({ agentId, isLead: agentId === input.leadId }));
}

export async function saveTeam(organizationId: string, id: string | null, input: TeamInput) {
  const members = await checkMembers(organizationId, input);
  const data = { name: input.name.trim(), description: input.description ?? '' };
  try {
    if (!id) return await prisma.agentTeam.create({ data: { ...data, organizationId, members: { create: members } }, include: TEAM_INCLUDE });
    const team = await prisma.agentTeam.findFirst({ where: { id, organizationId }, select: { id: true } });
    if (!team) throw new NotFoundError('Team');
    return await prisma.agentTeam.update({ where: { id }, data: { ...data, members: { deleteMany: {}, create: members } }, include: TEAM_INCLUDE });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw new ConflictError('A team with that name already exists.');
    throw err;
  }
}

export async function deleteTeam(organizationId: string, id: string): Promise<void> {
  const { count } = await prisma.agentTeam.deleteMany({ where: { id, organizationId } });
  if (!count) throw new NotFoundError('Team');
}

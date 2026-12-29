/** What people can do with a mission: start it, watch it, steer it, and decide what happens to the result. */
import { MissionStatus, MissionStepStatus, Prisma, RunStatus, TaskStatus, type Mission } from '@prisma/client';
import prisma from '../../config/database';
import { ConflictError, NotFoundError, ValidationError } from '../../utils/errors';
import { checkPermission } from '../../services/rbac.service';
import { createTask } from '../../services/task.service';
import { closeCard } from '../../services/cardMoves';
import { recordMemory } from '../../services/agentMemory.service';
import { envWithOrgProviders } from '../../services/modelProviderConfig.service';
import { assertModelChoice, type ModelRef } from '../agent-runtime/modelChoice';
import { listModelProviders } from '../agent-runtime/runtime/model/modelProviders';
import { cancelMission, missionEngine, note, pauseMission, resumeMission } from './missionEngine';
import { missionTokens, type StepResult } from './missionRun';
import { branchSha, changedFiles, deliver, diffText, dropBranch, type Checks, type MissionWorkspace } from './missionWorkspace';
import { fixer, rosterOrder, type CrewMember } from './plan';
import { onMission, recordCorrections } from '../../services/agentCorrection.service';
import { assertProjectAccess, change, mustBe, owned, type Viewer } from './missionAccess';
import { asBrief, lineCommentsOf, unsentComments } from './lineComments';
import { endTakeover, takeoverOf } from './takeover';

export type { Viewer };

export interface MissionInput {
  projectId: string;
  goal: string;
  teamId?: string;
  memberIds?: string[];
  leadId?: string;
  taskId?: string;
  approvePlan?: boolean;
  maxTokens?: number;
  maxRuns?: number;
  maxMinutes?: number;
  /** Everyone on this mission uses this model; left out = each agent's own. */
  model?: ModelRef;
}

const WRITE_TOOLS = ['write_file', 'edit_file'];

async function assembleCrew(organizationId: string, input: MissionInput): Promise<{ crew: CrewMember[]; teamId: string | null }> {
  let members: { agentId: string; isLead: boolean }[];
  /** Whose limits apply. */
  let teamId: string | null;
  if (input.memberIds?.length) {
    const lead = input.leadId ?? input.memberIds[0];
    if (!input.memberIds.includes(lead)) throw new ValidationError('The lead must be one of the members.');
    members = [...new Set(input.memberIds)].map((agentId) => ({ agentId, isLead: agentId === lead }));
    // Picking a team's agents by hand does not get around the team's limits.
    teamId = (await prisma.agentTeam.findFirst({ where: { organizationId, AND: members.map((m) => ({ members: { some: { agentId: m.agentId } } })) }, orderBy: { createdAt: 'asc' }, select: { id: true } }))?.id ?? null;
  } else {
    const team = await prisma.agentTeam.findFirst({
      where: { organizationId, ...(input.teamId ? { id: input.teamId } : {}) }, orderBy: { createdAt: 'asc' }, include: { members: { select: { agentId: true, isLead: true } } },
    });
    if (!team) throw new NotFoundError('Team');
    members = team.members;
    teamId = team.id;
  }
  const agents = await prisma.user.findMany({
    where: { id: { in: members.map((m) => m.agentId) }, organizationId, userType: 'AGENT', isActive: true, agentActive: true, agentProfile: { isNot: null } },
    select: { id: true, name: true, agentProfile: { select: { slug: true, title: true, specialty: true } }, agentPolicy: { select: { enabled: true, allowedTools: true } } },
  });
  const crew = rosterOrder(members.flatMap((m): CrewMember[] => {
    const a = agents.find((x) => x.id === m.agentId);
    if (!a?.agentProfile || a.agentPolicy?.enabled === false) return [];
    const tools = Array.isArray(a.agentPolicy?.allowedTools) ? (a.agentPolicy.allowedTools as string[]) : null;
    return [{ agentId: a.id, name: a.name, ...a.agentProfile, isLead: m.isLead, canWrite: !tools || WRITE_TOOLS.some((t) => tools.includes(t)) }];
  }));
  if (!crew.length) throw new ValidationError('Every agent on this team is switched off.');
  if (!crew.some((c) => c.canWrite)) throw new ValidationError('Nobody on this team is allowed to change files.');
  if (!crew.some((c) => c.isLead)) crew[0] = { ...crew[0], isLead: true };
  return { crew, teamId };
}

export async function startMission(viewer: Viewer, input: MissionInput): Promise<Mission> {
  await assertProjectAccess(viewer, input.projectId);
  const configured = listModelProviders(await envWithOrgProviders(viewer.organizationId)).some((p) => p.configured);
  if (!configured) throw new ValidationError('Connect a model first: open Models and choose one.');
  if (input.model) await assertModelChoice(viewer, input.model);
  const { crew, teamId } = await assembleCrew(viewer.organizationId, input);
  const goal = input.goal.trim();

  let taskId = input.taskId;
  if (taskId) {
    const task = await prisma.task.findFirst({ where: { id: taskId, projectId: input.projectId }, select: { id: true } });
    if (!task) throw new NotFoundError('Task');
    const live = await prisma.mission.count({ where: { taskId, status: { notIn: [MissionStatus.COMPLETED, MissionStatus.CANCELLED] } } });
    if (live) throw new ConflictError('A team is already working on this task.');
  } else {
    const firstLine = goal.split('\n')[0];
    const task = await createTask(input.projectId, { title: firstLine.length > 120 ? `${firstLine.slice(0, 117)}…` : firstLine, description: goal, status: TaskStatus.TODO, autonomyMode: 'EXECUTE_WITH_APPROVAL' }, viewer.id, viewer.role);
    taskId = task.id;
  }
  const mission = await prisma.mission.create({
    data: {
      organizationId: viewer.organizationId, projectId: input.projectId, taskId, teamId, createdById: viewer.id,
      goal, crew: crew as unknown as Prisma.InputJsonValue, approvePlan: input.approvePlan ?? false, model: input.model?.name ?? null, modelTier: input.model?.tier ?? null,
      ...(input.maxTokens ? { maxTokens: input.maxTokens } : {}), ...(input.maxRuns ? { maxRuns: input.maxRuns } : {}), ...(input.maxMinutes ? { maxMinutes: input.maxMinutes } : {}),
    },
  });
  await note(mission.id, 'created', `The team: ${crew.map((c) => c.name).join(', ')}.`);
  void missionEngine.kick(mission.id);
  return mission;
}

const LIST_SELECT = {
  id: true, goal: true, status: true, createdById: true, model: true, projectId: true, taskId: true, crew: true, blockedReason: true, summary: true, createdAt: true, updatedAt: true, endedAt: true,
  project: { select: { name: true } }, steps: { select: { status: true, kind: true } },
} as const;

export async function listMissions(viewer: Viewer, opts: { projectId?: string; limit?: number } = {}) {
  if (viewer.role === 'CLIENT') return [];
  const all = await checkPermission(viewer.role, 'project.view_all');
  return prisma.mission.findMany({
    where: { organizationId: viewer.organizationId, ...(opts.projectId ? { projectId: opts.projectId } : {}), ...(all ? {} : { project: { members: { some: { userId: viewer.id } } } }) },
    select: LIST_SELECT, orderBy: { createdAt: 'desc' }, take: Math.min(opts.limit ?? 30, 100),
  });
}

const RUN_FIELDS = {
  id: true, status: true, activity: true, model: true, inputTokens: true, outputTokens: true, totalTokens: true, startedAt: true, endedAt: true, error: true, createdAt: true,
  clarifications: { where: { status: 'PENDING' }, select: { id: true, question: true } },
  approvals: { where: { status: 'PENDING' }, select: { id: true, action: true, summary: true, detail: true } },
} as const;

export async function getMission(viewer: Viewer, id: string) {
  await owned(viewer, id);
  const m = await prisma.mission.findUniqueOrThrow({
    where: { id },
    include: {
      project: { select: { name: true } },
      steps: { orderBy: [{ position: 'asc' }, { createdAt: 'asc' }], include: { runs: { orderBy: { createdAt: 'desc' }, select: RUN_FIELDS } } },
      events: { orderBy: { at: 'asc' }, take: 300 },
    },
  });
  const ws = m.workspace as unknown as MissionWorkspace | null;
  const files = ws && m.branch && m.status !== MissionStatus.CANCELLED ? await changedFiles(ws, await branchSha(ws, m.branch)).catch(() => []) : [];
  const { leaseOwner: _o, leaseUntil: _u, ...rest } = m;
  const t = takeoverOf(m);
  return {
    ...rest,
    takeover: t && { byId: t.byId, byName: t.byName, at: t.at, dir: t.dir },
    lineComments: await lineCommentsOf(m),
    steps: m.steps.map((s) => ({ ...s, result: (({ proposal: _p, ...r }) => r)((s.result ?? {}) as StepResult) })),
    files,
    usage: { tokens: await missionTokens(id), runs: m.steps.reduce((n, s) => n + s.runs.length, 0) },
  };
}

export async function getMissionDiff(viewer: Viewer, id: string, file?: string) {
  const m = await owned(viewer, id);
  const ws = m.workspace as unknown as MissionWorkspace | null;
  if (!ws || !m.branch) return { text: '', cut: false };
  return diffText(ws, await branchSha(ws, m.branch), 200_000, file);
}

export async function pause(viewer: Viewer, id: string) {
  const m = await owned(viewer, id);
  if (!(await pauseMission(id))) mustBe(m, [], 'pause');
}

export async function resume(viewer: Viewer, id: string) {
  const m = await owned(viewer, id);
  if (!(await resumeMission(id))) mustBe(m, [], 'resume');
}

export async function cancel(viewer: Viewer, id: string) {
  const m = await owned(viewer, id);
  const close = await endTakeover(viewer, m);
  if (!(await cancelMission(id))) mustBe(m, [], 'cancel');
  await close?.();
}

export async function acceptPlan(viewer: Viewer, id: string) {
  const m = await owned(viewer, id);
  mustBe(m, [MissionStatus.PLAN_READY], 'start');
  await change(m, MissionStatus.RUNNING);
  await note(id, 'plan_accepted', 'The plan was accepted.');
  void missionEngine.kick(id);
}

/** A blocked mission tries again. Limits are raised only as far as the person says. */
export async function retryMission(viewer: Viewer, id: string, { model, ...more }: { maxTokens?: number; maxRuns?: number; maxMinutes?: number; model?: ModelRef | null } = {}) {
  const m = await owned(viewer, id);
  mustBe(m, [MissionStatus.BLOCKED], 'retry');
  if (model) await assertModelChoice(viewer, model);
  const planned = await prisma.missionStep.count({ where: { missionId: id, kind: { not: 'PLAN' } } });
  await prisma.missionStep.updateMany({ where: { missionId: id, status: MissionStepStatus.FAILED }, data: { status: MissionStepStatus.PENDING, attempts: 0, endedAt: null } });
  await change(m, planned ? MissionStatus.RUNNING : MissionStatus.PLANNING, { fixRounds: 0, ...more, ...(model !== undefined ? { model: model?.name ?? null, modelTier: model?.tier ?? null } : {}) });
  await note(id, 'retry', model ? `Trying again with ${model.name}.` : model === null ? 'Trying again with each agent\'s own model.' : 'Trying again.');
  void missionEngine.kick(id);
}

/** A person looks at unfinished work and takes over from here. */
export async function reviewAsIs(viewer: Viewer, id: string) {
  const m = await owned(viewer, id);
  mustBe(m, [MissionStatus.BLOCKED], 'review');
  const checks = m.checks as unknown as Checks | null;
  const state = !checks ? 'NOT TESTED.' : checks.passed === false ? 'THE TESTS FAIL.' : checks.passed ? 'The tests passed.' : 'NOT TESTED: the project has no tests.';
  await change(m, MissionStatus.AWAITING_REVIEW, { summary: `UNFINISHED: ${m.blockedReason ?? 'stopped early.'} ${state}` });
  await note(id, 'ready', 'You chose to review the unfinished work.');
}

export async function decide(viewer: Viewer, id: string, decision: 'accept' | 'changes' | 'discard', comment?: string) {
  const m = await owned(viewer, id);
  mustBe(m, [MissionStatus.AWAITING_REVIEW], decision === 'accept' ? 'accept' : 'decide on');
  const ws = m.workspace as unknown as MissionWorkspace;

  if (decision === 'changes') {
    const said = comment?.trim() ?? '';
    const lines = await unsentComments(id);
    if (!said && !lines.length) throw new ValidationError('Say what should change, or comment on a line.');
    const crew = m.crew as unknown as CrewMember[];
    const who = fixer(crew);
    if (!who) throw new ValidationError('Nobody on this team is allowed to change files.');
    const n = await prisma.missionStep.count({ where: { missionId: id, kind: 'FIX' } });
    const key = `fix-${n + 1}`;
    const brief = [
      'The person who owns this work asked for:', ...(said ? [said] : []),
      ...(lines.length ? ['', 'Their comments on single lines. Deal with every one, and say at the end what you did about each. Line numbers may have moved, so look for the quoted line:', asBrief(lines)] : []),
    ].join('\n');
    await change(m, MissionStatus.RUNNING, { fixRounds: 0, checks: Prisma.DbNull, summary: null });
    await prisma.missionStep.create({ data: { missionId: id, position: 11 + n, key, kind: 'FIX', title: 'Make the changes you asked for', brief, agentId: who.agentId } });
    if (lines.length) await prisma.missionLineComment.updateMany({ where: { id: { in: lines.map((l) => l.id) } }, data: { stepKey: key } });
    const about = lines.length ? `${lines.length} comment${lines.length === 1 ? '' : 's'} on the code` : '';
    await note(id, 'changes', `You asked for changes: ${[said.slice(0, 500), about].filter(Boolean).join(' + ')}`);
    // Whoever last wrote a file is the one who can learn from a comment on it.
    const builds = await prisma.missionStep.findMany({ where: { missionId: id, kind: { in: ['WORK', 'FIX'] }, status: 'DONE' }, orderBy: { endedAt: 'desc' }, select: { agentId: true, result: true } });
    const writer = (file: string) => builds.find((s) => ((s.result ?? {}) as StepResult).changedFiles?.includes(file))?.agentId ?? who.agentId;
    await recordCorrections(onMission(m), viewer.id, 'changes_requested', [{ agentId: who.agentId, text: said }]);
    await recordCorrections(onMission(m), viewer.id, 'line_comment', lines.map((l) => ({ agentId: writer(l.path), text: `${l.path}: \`${l.quote.trim()}\`\n${l.body}` })));
    void missionEngine.kick(id);
    return { message: `${who.name} is on it.`, url: null };
  }

  if (decision === 'discard') {
    await change(m, MissionStatus.CANCELLED, { endedAt: new Date() });
    await dropBranch(ws, m.branch!);
    await note(id, 'discarded', 'The work was thrown away.');
    return { message: 'The work was thrown away.', url: null };
  }

  const out = await deliver(ws, { id, taskId: m.taskId, branch: m.branch!, title: m.goal.split('\n')[0].slice(0, 100), body: `${m.goal}\n\n${m.summary ?? ''}` });
  await change(m, MissionStatus.COMPLETED, { endedAt: new Date(), resultUrl: out.url });
  await note(id, 'completed', `You accepted the work. ${out.message}`);
  const card = await closeCard({ taskId: m.taskId, actorId: viewer.id, role: viewer.role, missionId: id, reason: 'The mission\'s work was accepted.' });
  if (!card.moved && !/already done/.test(card.why)) await note(id, 'card', `The card stays open: ${card.why}`);
  const last = await prisma.agentRun.findFirst({ where: { missionStep: { missionId: id }, status: RunStatus.SUCCEEDED }, orderBy: { createdAt: 'desc' }, select: { id: true } });
  const files = await changedFiles(ws, await branchSha(ws, m.branch!)).catch(() => []);
  await recordMemory({ projectId: m.projectId, kind: 'mission', content: `Done: ${m.goal.slice(0, 600)}\nFiles: ${files.map((f) => f.path).slice(0, 20).join(', ')}`, ...(last ? { sourceRunId: last.id } : {}) }).catch(() => undefined);
  return out;
}


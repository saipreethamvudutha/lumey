/**
 * People and agents talking on a card. A person writes a comment that names an agent; this finds the
 * run that should read it, wakes finished work, or starts new work. The agent's loop picks messages up
 * between two steps (see LoopController), and its answers come back as comments.
 *
 * Talking to an agent gives it work, so it needs the same right as starting a run. A message never
 * approves anything and never changes what the agent is allowed to do.
 */
import { MissionStatus, MissionStepKind, MissionStepStatus, RunStatus, TaskStatus, UserType, type User } from '@prisma/client';
import prisma from '../../config/database';
import { viewerCanSeeAgents } from '../../lib/agentVisibility';
import { logger } from '../../lib/logger';
import { htmlToText } from '../../lib/plainText';
import { isTerminal } from '../../lib/runLifecycle';
import { resolveEffectivePolicy } from '../../services/agentPolicy.service';
import { transitionRun } from '../../services/agentRun.service';
import { dailyTokensLeft } from '../../services/dailyTokens';
import { checkPermission } from '../../services/rbac.service';
import { getTranscript } from '../../services/runTranscript.service';
import { AppError } from '../../utils/errors';
import { answerClarification, assertModelConnected, startRun } from './runOrchestrator';
import { MAX_UNREAD, OPEN } from './conversation';

type Sender = Pick<User, 'id' | 'role' | 'organizationId' | 'userType' | 'canViewAgents'>;
interface Addressed { id: string; name: string }

const MAX_AGENTS = 5;
const OVER: MissionStatus[] = [MissionStatus.COMPLETED, MissionStatus.CANCELLED];

/** The agents a comment speaks to: those named with @, and those picked. Nobody, if this person may not see agents. */
export async function agentsAddressed(sender: Sender, html: string, picked: readonly string[] = []): Promise<Addressed[]> {
  if (sender.userType !== UserType.HUMAN || !viewerCanSeeAgents(sender)) return [];
  const text = htmlToText(html).toLowerCase();
  if (!picked.length && !text.includes('@')) return [];
  const agents = await prisma.user.findMany({ where: { organizationId: sender.organizationId, userType: UserType.AGENT, isActive: true, agentProfile: { isNot: null } }, select: { id: true, name: true } });
  // The longest name first, and each spot in the text once: "@Byte Two" is not also "@Byte".
  let rest = text;
  const named = new Set<string>();
  for (const a of [...agents].sort((x, y) => y.name.length - x.name.length)) {
    const tag = `@${a.name.toLowerCase()}`;
    for (let at = rest.indexOf(tag); at >= 0; at = rest.indexOf(tag, at + 1)) {
      if (/[\p{L}\p{N}]/u.test(rest[at + tag.length] ?? '')) continue;
      named.add(a.id);
      rest = `${rest.slice(0, at)}${' '.repeat(tag.length)}${rest.slice(at + tag.length)}`;
    }
  }
  return agents.filter((a) => named.has(a.id) || picked.includes(a.id)).slice(0, MAX_AGENTS);
}

/** Where a message goes. A `problem` is said to the person and ends the matter. */
type Place = { runId?: string; missionId?: string; read?: true } | { problem: string };

/** The agent asked this person's team a question: what they write is the answer. */
async function answerOpenQuestion(runId: string, text: string, userId: string): Promise<boolean> {
  const question = await prisma.runClarificationRequest.findFirst({ where: { runId, status: 'PENDING' }, select: { id: true } });
  if (!question) return false;
  try {
    await answerClarification({ clarificationId: question.id, answer: text, userId });
    return true;
  } catch (err) {
    // Another server holds this run: the message stays open, and that server's sweep gives the answer.
    if (!(err instanceof AppError)) throw err;
    return false;
  }
}

/** A message sent in the moment before the question was saved still counts as the answer. */
const JUST_BEFORE_MS = 5_000;
async function answerLate(runIds: string[], missionIds: string[]): Promise<void> {
  const questions = await prisma.runClarificationRequest.findMany({
    where: { status: 'PENDING', run: { status: RunStatus.AWAITING_INPUT, OR: [{ id: { in: runIds } }, { missionStep: { missionId: { in: missionIds } } }] } },
    select: { runId: true, askedAt: true, run: { select: { agentId: true, missionStep: { select: { missionId: true } } } } },
  });
  for (const q of questions) {
    const missionId = q.run.missionStep?.missionId;
    const m = await prisma.agentMessage.findFirst({
      where: { ...OPEN, agentId: q.run.agentId, createdAt: { gte: new Date(q.askedAt.getTime() - JUST_BEFORE_MS) }, OR: [{ runId: q.runId }, ...(missionId ? [{ missionId }] : [])] },
      orderBy: { createdAt: 'asc' },
    });
    if (m && (await answerOpenQuestion(q.runId, m.content, m.authorId))) await prisma.agentMessage.update({ where: { id: m.id }, data: { readAt: new Date(), runId: q.runId } });
  }
}

async function placeOnMission(mission: { id: string; status: MissionStatus; crew: unknown }, agent: Addressed, text: string, senderId: string): Promise<Place> {
  if (!(mission.crew as { agentId: string }[]).some((c) => c.agentId === agent.id)) return { problem: `${agent.name} is not on the team that works on this card.` };
  if (mission.status === MissionStatus.AWAITING_REVIEW) return { problem: 'The team is finished and waits for your decision. Use "Ask for changes" on the mission.' };
  const run = await prisma.agentRun.findFirst({ where: { agentId: agent.id, status: RunStatus.AWAITING_INPUT, missionStep: { missionId: mission.id } }, select: { id: true } });
  if (run && (await answerOpenQuestion(run.id, text, senderId))) return { runId: run.id, missionId: mission.id, read: true };
  if (mission.status !== MissionStatus.PLANNING) {
    const more = await prisma.missionStep.count({ where: { missionId: mission.id, agentId: agent.id, kind: { in: [MissionStepKind.WORK, MissionStepKind.FIX] }, status: { in: [MissionStepStatus.PENDING, MissionStepStatus.RUNNING, MissionStepStatus.FAILED] } } });
    if (!more) return { problem: `${agent.name} has nothing left to build on this mission, so it cannot act on this. Write to someone who is still working, or ask for changes at the end.` };
  }
  return { missionId: mission.id };
}

const LIVE: RunStatus[] = [RunStatus.QUEUED, RunStatus.RUNNING, RunStatus.PAUSED, RunStatus.AWAITING_INPUT, RunStatus.BLOCKED];

async function place(sender: Sender, task: { id: string; status: TaskStatus }, agent: Addressed, text: string): Promise<Place> {
  if (!(await checkPermission(sender.role, 'run.control'))) return { problem: `Your role cannot give agents work, so ${agent.name} did not get this.` };
  if ((await prisma.agentMessage.count({ where: { taskId: task.id, agentId: agent.id, ...OPEN } })) >= MAX_UNREAD) return { problem: `${agent.name} still has ${MAX_UNREAD} messages to read on this card.` };
  const policy = await resolveEffectivePolicy(agent.id);
  const { agentActive } = await prisma.user.findUniqueOrThrow({ where: { id: agent.id }, select: { agentActive: true } });
  if (!policy.enabled || !agentActive) return { problem: `${agent.name} is switched off.` };

  const mission = await prisma.mission.findFirst({ where: { taskId: task.id, status: { notIn: OVER } }, select: { id: true, status: true, crew: true } });
  if (mission) return placeOnMission(mission, agent, text, sender.id);

  const run = await prisma.agentRun.findFirst({
    where: { taskId: task.id, agentId: agent.id, missionStepId: null }, orderBy: { createdAt: 'desc' },
    select: { id: true, status: true, pullRequests: { select: { state: true } } },
  });
  if (run && LIVE.includes(run.status)) return (await answerOpenQuestion(run.id, text, sender.id)) ? { runId: run.id, read: true } : { runId: run.id };
  if (task.status === TaskStatus.DONE) return { problem: 'This card is done. Move it back to work on it again.' };
  // Its pull request was merged or closed: nothing can be added to that branch, so it starts afresh.
  const closed = run && run.pullRequests.length > 0 && run.pullRequests.every((p) => p.state !== 'OPEN');
  if (run?.status === RunStatus.AWAITING_REVIEW && !closed) return { runId: run.id };
  return { runId: (await startRun({ taskId: task.id, agentId: agent.id, requestedById: sender.id })).id };
}

/** Hand a comment to the agents it speaks to. Never throws for one agent's sake: the reason is kept beside the comment. */
export async function sendToAgents(sender: Sender, m: { taskId: string; commentId: string; html: string }, agents: readonly Addressed[]): Promise<void> {
  const task = await prisma.task.findUniqueOrThrow({ where: { id: m.taskId }, select: { id: true, status: true } });
  const content = htmlToText(m.html);
  for (const agent of agents) {
    let to: Place;
    try {
      to = await place(sender, task, agent, content);
    } catch (err) {
      if (!(err instanceof AppError)) logger.error({ err, taskId: task.id, agentId: agent.id }, '[agent-messages] could not deliver');
      to = { problem: err instanceof AppError ? err.message : `${agent.name} could not be reached. Try again.` };
    }
    const row = await prisma.agentMessage.create({
      data: {
        taskId: task.id, agentId: agent.id, authorId: sender.id, commentId: m.commentId, content,
        ...('problem' in to ? { problem: to.problem } : { runId: to.runId ?? null, missionId: to.missionId ?? null, readAt: to.read ? new Date() : null }),
      },
    });
    if (row.runId && !row.readAt && !row.problem) await wake(row.runId).catch((err) => logger.warn({ err, runId: row.runId }, '[agent-messages] will wake it at the next look'));
  }
}

const giveUp = (where: object, problem: string) => prisma.agentMessage.updateMany({ where: { ...where, ...OPEN }, data: { problem } });

/** Finished work with a new message goes back to the agent. Does nothing while a server still holds the run. */
async function wake(runId: string): Promise<void> {
  const run = await prisma.agentRun.findUnique({ where: { id: runId }, select: { status: true, agentId: true, organizationId: true, claimedBy: true, leaseExpiresAt: true, agent: { select: { name: true, isActive: true, agentActive: true } } } });
  if (run?.status !== RunStatus.AWAITING_REVIEW) return;
  if (run.claimedBy && run.leaseExpiresAt && run.leaseExpiresAt > new Date()) return;
  // Checked before it leaves review: a run that then cannot start would fail and take finished work with it.
  const policy = await resolveEffectivePolicy(run.agentId);
  const off = !policy.enabled || !run.agent.isActive || !run.agent.agentActive;
  const problem = off ? `${run.agent.name} is switched off.`
    : (await dailyTokensLeft(run.agentId, policy.maxDailyTokens)) <= 0 ? `${run.agent.name} has used its tokens for the last 24 hours.`
      : !(await getTranscript(runId))?.messages.length ? 'This work kept no conversation to go on from. Start a new run.'
        : await assertModelConnected(run.organizationId).then(() => null, (err: Error) => err.message);
  if (problem) return void (await giveUp({ runId }, problem));
  // Before it is queued, so that a worker's fresh claim is never wiped.
  await prisma.agentRun.updateMany({ where: { id: runId, status: RunStatus.AWAITING_REVIEW }, data: { claimedBy: null, claimedAt: null, leaseExpiresAt: null, attempts: 0 } });
  await transitionRun(runId, RunStatus.QUEUED);
}

/** Wake what a message arrived for too late, and close what nobody will read any more. */
export async function settleMessages(): Promise<void> {
  const open = await prisma.agentMessage.findMany({ where: OPEN, select: { runId: true, missionId: true }, distinct: ['runId', 'missionId'] });
  if (!open.length) return;
  const ids = (k: 'runId' | 'missionId') => open.flatMap((m) => m[k] ?? []);
  const runs = await prisma.agentRun.findMany({ where: { id: { in: ids('runId') } }, select: { id: true, status: true } });
  const over = await prisma.mission.findMany({ where: { id: { in: ids('missionId') }, status: { in: OVER } }, select: { id: true } });
  for (const r of runs) {
    if (isTerminal(r.status)) await giveUp({ runId: r.id }, 'The work ended before this was read.');
    else if (r.status === RunStatus.AWAITING_REVIEW) await wake(r.id).catch((err) => logger.warn({ err, runId: r.id }, '[agent-messages] could not wake a run'));
  }
  await answerLate(ids('runId'), ids('missionId')).catch((err) => logger.warn({ err }, '[agent-messages] could not pass on an answer'));
  // It came in while the mission was handed over, too late for a step of its own.
  const ready = await prisma.mission.findMany({ where: { id: { in: ids('missionId') }, status: MissionStatus.AWAITING_REVIEW }, select: { id: true } });
  if (ready.length) await giveUp({ missionId: { in: ready.map((m) => m.id) } }, 'The team finished before this was read. Use "Ask for changes" on the mission.');
  if (over.length) await giveUp({ missionId: { in: over.map((m) => m.id) } }, 'The mission ended before this was read.');
}

let timer: NodeJS.Timeout | undefined;
export const messageSweep = {
  start(everyMs = 3_000): void {
    let busy = false;
    timer ??= setInterval(() => {
      if (busy) return;
      busy = true;
      settleMessages().catch((err) => logger.warn({ err }, '[agent-messages] sweep failed (non-fatal)')).finally(() => { busy = false; });
    }, everyMs);
    timer.unref();
  },
  stop(): void {
    clearInterval(timer);
    timer = undefined;
  },
};

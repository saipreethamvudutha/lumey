/**
 * While you were away: everything the agents did since a person last looked. Read straight from
 * what was recorded while it happened; nothing is summed up by a model, so nothing can be made up.
 */
import { MissionStatus, RunStatus, type Prisma, type User } from '@prisma/client';
import prisma from '../config/database';
import { listMoves } from './cardMoves';
import { runScope } from './fleet.service';
import { listInboxItems } from './runInbox.service';

/** These wait for a person, however long ago they stopped. */
const NEEDS_A_PERSON: MissionStatus[] = [MissionStatus.BLOCKED, MissionStatus.PLAN_READY, MissionStatus.AWAITING_REVIEW];
/** Before anyone has looked for the first time: one night. */
const FIRST_LOOK_MS = 16 * 3_600_000;
const LONGEST_MS = 14 * 86_400_000;
const MAX_RUNS = 300;
const MAX_MOVES = 200;

export async function getAgentDigest(viewer: User, opts: { since?: Date; mineOnly?: boolean } = {}) {
  const now = new Date();
  const asked = opts.since ?? viewer.agentsSeenAt ?? new Date(now.getTime() - FIRST_LOOK_MS);
  const since = new Date(Math.min(now.getTime(), Math.max(asked.getTime(), now.getTime() - LONGEST_MS)));
  const empty = { since, until: now, lastLooked: viewer.agentsSeenAt, totals: { runs: 0, delivered: 0, failed: 0, stillGoing: 0, tokens: 0, files: 0, moves: 0, waiting: 0 }, agents: [], moves: [], missions: [], waiting: [], capped: false };
  const scope = await runScope(viewer);
  if (!scope) return empty;

  const mine: Prisma.UserWhereInput = opts.mineOnly ? { agentProfile: { is: { ownerId: viewer.id } } } : {};
  const [runs, moved, inbox, missions] = await Promise.all([
    prisma.agentRun.findMany({
      // Whatever ended, or is still going, in that time. Not what a later review touched.
      where: { AND: [scope, { agent: mine }, { OR: [{ workEndedAt: { gte: since } }, { workEndedAt: null, OR: [{ createdAt: { gte: since } }, { startedAt: { gte: since } }, { status: RunStatus.AWAITING_INPUT, updatedAt: { gte: since } }] }] }] },
      orderBy: { createdAt: 'desc' }, take: MAX_RUNS + 1,
      select: {
        id: true, status: true, summary: true, error: true, totalTokens: true, startedAt: true, workEndedAt: true, createdAt: true, autonomous: true, model: true,
        agent: { select: { id: true, name: true, agentProfile: { select: { character: true, color: true, title: true } } } },
        task: { select: { id: true, title: true, taskNumber: true, projectId: true, project: { select: { name: true } } } },
        missionStep: { select: { kind: true, title: true, result: true, mission: { select: { id: true, goal: true } } } },
        commits: { select: { sha: true, message: true } },
        pullRequests: { select: { url: true, number: true, title: true } },
      },
    }),
    listMoves(viewer, { by: 'AGENT', since, limit: MAX_MOVES, ...(opts.mineOnly ? { overseerId: viewer.id } : {}) }),
    listInboxItems(viewer),
    prisma.mission.findMany({
      where: {
        organizationId: viewer.organizationId,
        // The same projects the runs above come from. A mission can stop before its first run.
        ...(scope.task ? { project: { members: { some: { userId: viewer.id } } } } : {}),
        AND: [
          { OR: [{ status: { in: NEEDS_A_PERSON } }, { status: MissionStatus.COMPLETED, updatedAt: { gte: since } }] },
          ...(opts.mineOnly ? [{ OR: [{ createdById: viewer.id }, { steps: { some: { agent: mine } } }] }] : []),
        ],
      },
      orderBy: { updatedAt: 'desc' }, take: 30, select: { id: true, goal: true, status: true, summary: true, blockedReason: true, updatedAt: true, project: { select: { name: true } } },
    }),
  ]);
  const capped = runs.length > MAX_RUNS || moved.next !== null;
  const seen = runs.slice(0, MAX_RUNS).map(({ missionStep, ...r }) => {
    const { workEndedAt, ...rest } = r;
    const result = missionStep?.result as { runId?: string; changedFiles?: string[] } | null | undefined;
    return {
      ...rest,
      endedAt: workEndedAt,
      mission: missionStep ? { ...missionStep.mission, step: missionStep.title, kind: missionStep.kind } : null,
      // Only what this very run changed, not an earlier try at the same step.
      files: result?.runId === r.id ? result.changedFiles ?? [] : [],
    };
  });
  const is = (...s: RunStatus[]) => (r: { status: RunStatus }) => s.includes(r.status);
  const count = (rs: typeof seen) => {
    const delivered = rs.filter(is(RunStatus.SUCCEEDED, RunStatus.AWAITING_REVIEW)).length;
    const failed = rs.filter(is(RunStatus.FAILED)).length;
    const cancelled = rs.filter(is(RunStatus.CANCELLED)).length;
    return { runs: rs.length, delivered, failed, stillGoing: rs.length - delivered - failed - cancelled, tokens: rs.reduce((n, r) => n + r.totalTokens, 0), files: new Set(rs.flatMap((r) => r.files.map((f) => `${r.mission?.id}:${f}`))).size };
  };
  const agents = [...new Map(seen.map((r) => [r.agent.id, r.agent])).values()].map((a) => {
    const theirs = seen.filter((r) => r.agent.id === a.id);
    return { id: a.id, name: a.name, character: a.agentProfile?.character ?? 'byte', color: a.agentProfile?.color ?? '#64748b', title: a.agentProfile?.title ?? 'Agent', ...count(theirs), work: theirs.map(({ agent: _a, ...r }) => r) };
  }).sort((x, y) => y.runs - x.runs);
  const waiting = opts.mineOnly ? inbox.filter((i) => i.agent.ownerId === viewer.id) : inbox;
  return { since, until: now, lastLooked: viewer.agentsSeenAt, totals: { ...count(seen), moves: moved.moves.length, waiting: waiting.length + missions.filter((m) => NEEDS_A_PERSON.includes(m.status)).length }, agents, moves: moved.moves, missions, waiting, capped };
}

/** Remember that they have read it, up to the moment the page was made, so nothing after it is lost. */
export async function markAgentsSeen(viewer: User, until: Date): Promise<{ agentsSeenAt: Date }> {
  const at = new Date(Math.min(until.getTime(), Date.now()));
  // Never backwards: an old tab must not bring yesterday back.
  await prisma.user.updateMany({ where: { id: viewer.id, OR: [{ agentsSeenAt: null }, { agentsSeenAt: { lt: at } }] }, data: { agentsSeenAt: at } });
  return { agentsSeenAt: at };
}

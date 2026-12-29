/**
 * How each agent is really doing, so people can improve it. Every number is counted from what runs
 * recorded; a rate is null while there is nothing to divide by. The advice at the end is a few
 * plain rules over those same numbers, each with its evidence. No model writes any of it.
 */
import { ApprovalStatus, MissionStepKind, RunStatus } from '@prisma/client';
import prisma from '../config/database';
import { NotFoundError } from '../utils/errors';
import { runScope, type FleetViewer } from './fleet.service';
import { percentile } from './observability.service';

const MAX_RUNS = 5_000;
/** The agent did what it was asked: accepted already, or waiting for a person to look. */
const DELIVERED: ReadonlySet<RunStatus> = new Set([RunStatus.SUCCEEDED, RunStatus.AWAITING_REVIEW]);

export interface ToolUse { tool: string; calls: number; failed: number; avgMs: number | null }
export interface ModelUse { model: string; runs: number; delivered: number; failed: number; rate: number | null; tokensPerRun: number | null; medianSeconds: number | null; requests: number; requestErrors: number; avgLatencyMs: number | null; costUsd: number }
export interface AgentInsight {
  agentId: string;
  name: string;
  character: string;
  color: string;
  owner: { id: string; name: string } | null;
  runs: number;
  delivered: number;
  failed: number;
  cancelled: number;
  active: number;
  /** delivered / (delivered + failed) */
  rate: number | null;
  /** Runs it began by itself. */
  autonomous: number;
  tokens: number;
  medianSeconds: number | null;
  toolCalls: number;
  toolFailures: number;
  blocked: number;
  securityFindings: number;
  questions: number;
  approvals: { asked: number; approved: number; rejected: number };
  mission: { steps: number; retried: number; reviews: number; changesRequested: number };
  cardMoves: number;
  tools: ToolUse[];
  models: { model: string; runs: number; delivered: number; failed: number }[];
}
export interface Advice { agentId: string | null; kind: 'tool' | 'policy' | 'quality' | 'model' | 'questions' | 'retries' | 'owner' | 'security'; text: string; evidence: string }
export interface Insights {
  windowDays: number;
  /** More runs than are counted here: only the newest are. */
  capped: boolean;
  agents: AgentInsight[];
  models: ModelUse[];
  daily: { day: string; delivered: number; failed: number; tokens: number }[];
  advice: Advice[];
}

const rate = (good: number, bad: number): number | null => (good + bad ? good / (good + bad) : null);
const pct = (x: number): string => `${Math.round(x * 100)}%`;

export function adviceFor(a: AgentInsight): Advice[] {
  const out: Advice[] = [];
  const add = (kind: Advice['kind'], text: string, evidence: string) => out.push({ agentId: a.agentId, kind, text, evidence });
  if (a.securityFindings) add('security', `Look at what ${a.name} touched before it works again.`, `${a.securityFindings} security finding${a.securityFindings === 1 ? '' : 's'}`);
  for (const t of a.tools) {
    if (t.calls >= 5 && t.failed / t.calls >= 0.3) add('tool', `${a.name} has trouble with ${t.tool}. A skill that shows how to use it here may help.`, `${t.failed} of ${t.calls} calls failed`);
  }
  if (a.blocked >= 3) add('policy', `${a.name} keeps asking for tools it may not use. Allow them, or tell it in a skill to work without them.`, `${a.blocked} calls blocked`);
  const known = a.models.filter((m) => m.delivered + m.failed >= 5).map((m) => ({ ...m, rate: rate(m.delivered, m.failed)! })).sort((x, y) => y.rate - x.rate);
  const [best, worst] = [known[0], known[known.length - 1]];
  if (known.length > 1 && best.rate - worst.rate >= 0.2) {
    add('model', `${a.name} does better with ${best.model} than with ${worst.model}.`, `${pct(best.rate)} against ${pct(worst.rate)} of runs finished`);
  } else if (a.delivered + a.failed >= 4 && a.rate !== null && a.rate < 0.5) {
    add('quality', `Most of ${a.name}'s runs fail. Try smaller cards, clearer acceptance criteria, or another model.`, `${a.failed} of ${a.delivered + a.failed} runs failed`);
  }
  if (a.mission.steps >= 4 && a.mission.retried / a.mission.steps >= 0.5) add('retries', `${a.name} often needs a second try on missions.`, `${a.mission.retried} of ${a.mission.steps} steps were repeated`);
  if (a.questions >= 3 && a.questions / Math.max(a.runs, 1) >= 0.5) add('questions', `${a.name} asks a lot. Put the answers it keeps needing into a skill.`, `${a.questions} questions in ${a.runs} runs`);
  if (!a.owner && a.runs) add('owner', `Nobody oversees ${a.name}.`, `${a.runs} run${a.runs === 1 ? '' : 's'} in this period`);
  return out;
}

const URGENT: Advice['kind'][] = ['security', 'quality', 'model', 'tool', 'policy', 'retries', 'questions', 'owner'];

export async function getAgentInsights(viewer: FleetViewer & { organizationId: string }, days = 7): Promise<Insights> {
  const windowDays = Math.min(Math.max(Math.floor(days) || 7, 1), 90);
  const scope = await runScope(viewer);
  if (!scope) return { windowDays, capped: false, agents: [], models: [], daily: [], advice: [] };
  const since = new Date(Date.now() - windowDays * 86_400_000);

  const runs = await prisma.agentRun.findMany({
    where: { ...scope, createdAt: { gte: since } }, orderBy: { createdAt: 'desc' }, take: MAX_RUNS,
    select: {
      id: true, agentId: true, status: true, model: true, totalTokens: true, startedAt: true, workEndedAt: true, createdAt: true, autonomous: true,
      missionStep: { select: { id: true, kind: true, attempts: true, result: true } },
      approvals: { select: { status: true } }, _count: { select: { clarifications: true } },
    },
  });
  const ids = runs.map((r) => r.id);
  const [people, tools, notFound, notes, requests, moves] = await Promise.all([
    prisma.user.findMany({
      where: { organizationId: viewer.organizationId, userType: 'AGENT', OR: [{ id: { in: [...new Set(runs.map((r) => r.agentId))] } }, { agentProfile: { isNot: null } }] },
      select: { id: true, name: true, agentProfile: { select: { character: true, color: true, owner: { select: { id: true, name: true } } } } }, orderBy: { createdAt: 'asc' },
    }),
    prisma.runStep.groupBy({ by: ['runId', 'tool', 'ok'], where: { runId: { in: ids }, tool: { not: null }, NOT: { title: { startsWith: 'Blocked by policy' } } }, _count: { _all: true }, _sum: { durationMs: true } }),
    // Looking for a file that is not there yet is a question, not trouble with the tool.
    prisma.runStep.groupBy({ by: ['runId', 'tool'], where: { runId: { in: ids }, tool: { in: ['read_file', 'list_dir'] }, ok: false, detail: { contains: 'ENOENT' } }, _count: { _all: true } }),
    prisma.runStep.findMany({ where: { runId: { in: ids }, OR: [{ title: { startsWith: 'Blocked by policy' } }, { title: { startsWith: 'Security:' } }] }, select: { runId: true, title: true } }),
    prisma.modelRequestLog.groupBy({ by: ['model', 'outcome'], where: { organizationId: viewer.organizationId, runId: { in: ids } }, _count: { _all: true }, _sum: { latencyMs: true, estimatedCostUsdMicros: true } }),
    prisma.taskStatusHistory.groupBy({ by: ['changedBy'], where: { actorType: 'AGENT', changedAt: { gte: since }, task: { project: { organizationId: viewer.organizationId }, ...(scope.task as object | undefined) } }, _count: { _all: true } }),
  ]);
  const agentOf = new Map(runs.map((r) => [r.id, r.agentId]));
  const seconds = (rs: typeof runs) => percentile(rs.flatMap((r) => (r.startedAt && r.workEndedAt ? [(r.workEndedAt.getTime() - r.startedAt.getTime()) / 1000] : [])), 50);
  const split = (rs: typeof runs) => ({ delivered: rs.filter((r) => DELIVERED.has(r.status)).length, failed: rs.filter((r) => r.status === RunStatus.FAILED).length });
  const byModel = (rs: typeof runs) => [...new Set(rs.flatMap((r) => (r.model ? [r.model] : [])))].map((model) => ({ model, rows: rs.filter((r) => r.model === model) }));

  const agents = people.map((p): AgentInsight => {
    const mine = runs.filter((r) => r.agentId === p.id);
    const { delivered, failed } = split(mine);
    const cancelled = mine.filter((r) => r.status === RunStatus.CANCELLED).length;
    const used = tools.filter((t) => agentOf.get(t.runId) === p.id);
    const perTool = [...new Set(used.map((t) => t.tool!))].map((tool): ToolUse => {
      const rows = used.filter((t) => t.tool === tool);
      const calls = rows.reduce((n, t) => n + t._count._all, 0);
      const ms = rows.reduce((n, t) => n + (t._sum.durationMs ?? 0), 0);
      return { tool, calls, failed: rows.filter((t) => t.ok === false).reduce((n, t) => n + t._count._all, 0) - notFound.filter((t) => t.tool === tool && agentOf.get(t.runId) === p.id).reduce((n, t) => n + t._count._all, 0), avgMs: calls ? Math.round(ms / calls) : null };
    }).sort((x, y) => y.calls - x.calls);
    const mineNotes = notes.filter((n) => agentOf.get(n.runId) === p.id);
    // A step has a run per try; count the step once.
    const steps = [...new Map(mine.flatMap((r) => (r.missionStep ? [[r.missionStep.id, r.missionStep] as const] : []))).values()];
    const work = steps.filter((s) => s.kind === MissionStepKind.WORK || s.kind === MissionStepKind.FIX);
    const reviews = steps.filter((s) => s.kind === MissionStepKind.REVIEW);
    const approvals = mine.flatMap((r) => r.approvals);
    return {
      agentId: p.id, name: p.name, character: p.agentProfile?.character ?? 'byte', color: p.agentProfile?.color ?? '#64748b', owner: p.agentProfile?.owner ?? null,
      runs: mine.length, delivered, failed, cancelled, active: mine.length - delivered - failed - cancelled, rate: rate(delivered, failed),
      autonomous: mine.filter((r) => r.autonomous).length,
      tokens: mine.reduce((n, r) => n + r.totalTokens, 0), medianSeconds: seconds(mine),
      toolCalls: perTool.reduce((n, t) => n + t.calls, 0), toolFailures: perTool.reduce((n, t) => n + t.failed, 0),
      blocked: mineNotes.filter((n) => n.title.startsWith('Blocked')).length, securityFindings: mineNotes.filter((n) => n.title.startsWith('Security:')).length,
      questions: mine.reduce((n, r) => n + r._count.clarifications, 0),
      approvals: { asked: approvals.length, approved: approvals.filter((a) => a.status === ApprovalStatus.APPROVED).length, rejected: approvals.filter((a) => a.status === ApprovalStatus.REJECTED).length },
      mission: { steps: work.length, retried: work.filter((s) => s.attempts > 1).length, reviews: reviews.length, changesRequested: reviews.filter((s) => (s.result as { verdict?: string } | null)?.verdict === 'request_changes').length },
      cardMoves: moves.find((m) => m.changedBy === p.id)?._count._all ?? 0,
      tools: perTool.slice(0, 12),
      models: byModel(mine).map(({ model, rows }) => ({ model, runs: rows.length, ...split(rows) })).sort((x, y) => y.runs - x.runs),
    };
  });

  const models = byModel(runs).map(({ model, rows }): ModelUse => {
    const s = split(rows);
    const asked = requests.filter((q) => q.model === model);
    const n = asked.reduce((t, q) => t + q._count._all, 0);
    return {
      model, runs: rows.length, ...s, rate: rate(s.delivered, s.failed), medianSeconds: seconds(rows),
      tokensPerRun: rows.length ? Math.round(rows.reduce((t, r) => t + r.totalTokens, 0) / rows.length) : null,
      requests: n, requestErrors: asked.filter((q) => q.outcome !== 'ok').reduce((t, q) => t + q._count._all, 0),
      avgLatencyMs: n ? Math.round(asked.reduce((t, q) => t + (q._sum.latencyMs ?? 0), 0) / n) : null,
      costUsd: asked.reduce((t, q) => t + (q._sum.estimatedCostUsdMicros ?? 0), 0) / 1e6,
    };
  }).sort((x, y) => y.runs - x.runs);

  const daily = Array.from({ length: windowDays }, (_, i) => {
    const day = new Date(Date.now() - (windowDays - 1 - i) * 86_400_000).toISOString().slice(0, 10);
    const rows = runs.filter((r) => r.createdAt.toISOString().slice(0, 10) === day);
    return { day, ...split(rows), tokens: rows.reduce((n, r) => n + r.totalTokens, 0) };
  });
  const advice = agents.flatMap(adviceFor).sort((x, y) => URGENT.indexOf(x.kind) - URGENT.indexOf(y.kind));
  return { windowDays, capped: runs.length === MAX_RUNS, agents, models, daily, advice };
}

/** One agent's latest runs, with what it worked with and how each ended. */
export async function getAgentRuns(viewer: FleetViewer & { organizationId: string }, agentId: string, limit = 25) {
  const agent = await prisma.user.findFirst({ where: { id: agentId, organizationId: viewer.organizationId, userType: 'AGENT' }, select: { id: true } });
  if (!agent) throw new NotFoundError('Agent');
  const scope = await runScope(viewer);
  if (!scope) return [];
  const runs = await prisma.agentRun.findMany({
    where: { ...scope, agentId }, orderBy: { createdAt: 'desc' }, take: Math.min(Math.max(limit, 1), 100),
    select: {
      id: true, status: true, model: true, totalTokens: true, startedAt: true, endedAt: true, createdAt: true, autonomous: true, requestedById: true, skillsUsed: true, error: true, summary: true,
      task: { select: { id: true, title: true, taskNumber: true, projectId: true } },
      missionStep: { select: { kind: true, title: true, missionId: true } },
      steps: { orderBy: { seq: 'asc' }, take: 200, select: { id: true, type: true, title: true, detail: true, tool: true, ok: true, durationMs: true, startedAt: true } },
    },
  });
  const names = await prisma.user.findMany({ where: { id: { in: runs.flatMap((r) => (r.requestedById ? [r.requestedById] : [])) } }, select: { id: true, name: true } });
  return runs.map(({ requestedById, ...r }) => ({ ...r, requestedBy: names.find((n) => n.id === requestedById) ?? null }));
}

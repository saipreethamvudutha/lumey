import api from './client';
import type { Agent, MissionStatus, MissionSummary } from './crew';
import type { InboxItem } from './inbox';
import type { ModelProviderKind } from './models';

export interface ModelRef { tier: ModelProviderKind; name: string }
export interface ModelChoice extends ModelRef { hosted: boolean; isDefault: boolean; /** The connection's name, when it is not the main one of its kind. */ connection?: string; fit: string | null; refused: string | null }

/** A gateway rule that decides the model before anyone's own choice does. */
export interface ModelRule { name: string; tier: ModelProviderKind; model: string | null; /** Null: always. */ onlyFor: string | null }

export type CardStatus = 'BACKLOG' | 'TODO' | 'IN_PROGRESS' | 'IN_REVIEW' | 'DONE';
export type MoveSource = 'BOARD' | 'FORM' | 'BULK' | 'REVIEW' | 'DAILY_UPDATE' | 'GITHUB' | 'RUN' | 'MISSION' | 'AGENT_TOOL';
export interface CardMove {
  id: string; taskId: string; fromStatus: CardStatus | null; toStatus: CardStatus; changedAt: string;
  task: { id: string; title: string; taskNumber: number; projectId: string; projectName: string };
  /** Null when an agent did it and this person may not see agents. */
  actor: { id: string; name: string; type: 'HUMAN' | 'AGENT'; character: string | null; color: string | null } | null;
  overseer: { id: string; name: string } | null;
  source: MoveSource | null; reason: string | null; runId: string | null; missionId: string | null;
}
export interface MoveFilter { projectId?: string; actorId?: string; overseerId?: string; by?: 'HUMAN' | 'AGENT' }

export interface Oversight { agents: Agent[]; waiting: InboxItem[]; missions: MissionSummary[]; moves: CardMove[] }

export type RunStatus = 'QUEUED' | 'RUNNING' | 'AWAITING_INPUT' | 'AWAITING_REVIEW' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'PAUSED';
export interface DigestRun {
  id: string; status: RunStatus; summary: string | null; error: string | null; totalTokens: number; startedAt: string | null; endedAt: string | null; createdAt: string; autonomous: boolean; model: string | null;
  task: { id: string; title: string; taskNumber: number; projectId: string; project: { name: string } };
  mission: { id: string; goal: string; step: string; kind: string } | null;
  files: string[]; commits: { sha: string; message: string }[]; pullRequests: { url: string; number: number | null; title: string }[];
}
interface DigestCounts { runs: number; delivered: number; failed: number; stillGoing: number; tokens: number; files: number }
export interface Digest {
  since: string; until: string; lastLooked: string | null; capped: boolean;
  totals: DigestCounts & { moves: number; waiting: number };
  agents: (DigestCounts & { id: string; name: string; character: string; color: string; title: string; work: DigestRun[] })[];
  moves: CardMove[]; waiting: InboxItem[];
  missions: { id: string; goal: string; status: MissionStatus; summary: string | null; blockedReason: string | null; updatedAt: string; project: { name: string } }[];
}

export interface AgentInsight {
  agentId: string; name: string; character: string; color: string; owner: { id: string; name: string } | null;
  runs: number; delivered: number; failed: number; cancelled: number; active: number; rate: number | null; autonomous: number; tokens: number; medianSeconds: number | null;
  toolCalls: number; toolFailures: number; blocked: number; securityFindings: number; questions: number;
  approvals: { asked: number; approved: number; rejected: number };
  mission: { steps: number; retried: number; reviews: number; changesRequested: number };
  cardMoves: number;
  tools: { tool: string; calls: number; failed: number; avgMs: number | null }[];
  models: { model: string; runs: number; delivered: number; failed: number }[];
}
export interface Insights {
  windowDays: number; capped: boolean; agents: AgentInsight[];
  models: { model: string; runs: number; delivered: number; failed: number; rate: number | null; tokensPerRun: number | null; medianSeconds: number | null; requests: number; requestErrors: number; avgLatencyMs: number | null; costUsd: number }[];
  daily: { day: string; delivered: number; failed: number; tokens: number }[];
  advice: { agentId: string | null; kind: string; text: string; evidence: string }[];
}
export interface AgentRunDetail {
  id: string; status: RunStatus; model: string | null; totalTokens: number; startedAt: string | null; endedAt: string | null; createdAt: string; autonomous: boolean; error: string | null; summary: string | null;
  skillsUsed: { id: string; name: string; version: number }[] | null; requestedBy: { id: string; name: string } | null;
  task: { id: string; title: string; taskNumber: number; projectId: string };
  missionStep: { kind: string; title: string; missionId: string } | null;
  steps: { id: string; type: string; title: string; detail: string | null; tool: string | null; ok: boolean | null; durationMs: number | null; startedAt: string }[];
}
export interface AgentSettings { model?: ModelRef | null; skillIds?: string[]; canMoveCards?: boolean; autonomous?: boolean; enabled?: boolean }

const get = async <T>(url: string, params?: object): Promise<T> => (await api.get(url, { params })).data.data;

export const getOversight = () => get<Oversight>('/oversight');
export const getDigest = (scope: 'mine' | 'all', since?: string) => get<Digest>('/oversight/digest', { scope, since });
export const markSeen = async (until: string): Promise<void> => { await api.post('/oversight/seen', { until }); };
export const listMoves = (filter: MoveFilter, after?: string) => get<{ moves: CardMove[]; next: string | null }>('/card-moves', { ...filter, after });
export const listTaskMoves = (taskId: string) => get<CardMove[]>(`/tasks/${taskId}/moves`);
export const listModelChoices = () => get<ModelChoice[]>('/crew/models');
export const listModelRules = (on: { projectId?: string; taskId?: string; agentIds?: string[] }) => get<ModelRule[]>('/crew/model-rules', { ...on, agentIds: on.agentIds?.join(',') });
export const listOverseers = () => get<{ id: string; name: string; role: string }[]>('/crew/overseers');
export const setOwner = async (agentId: string, ownerId: string | null): Promise<Agent> => (await api.put(`/crew/agents/${agentId}/owner`, { ownerId })).data.data;
export const saveAgentSettings = async (agentId: string, s: AgentSettings): Promise<Agent> => (await api.patch(`/crew/agents/${agentId}/settings`, s)).data.data;
export const getInsights = (days: number) => get<Insights>('/observability/agents', { days });
export const getAgentRuns = (agentId: string) => get<AgentRunDetail[]>(`/observability/agents/${agentId}/runs`);

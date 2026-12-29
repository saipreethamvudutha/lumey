import api from './client';
import type { ModelProviderKind } from './models';

export type AgentState = 'idle' | 'thinking' | 'working' | 'collaborating' | 'blocked' | 'reviewing' | 'completed' | 'failed' | 'sleeping' | 'waiting';
export type Specialty = 'COORDINATION' | 'ENGINEERING' | 'DEBUGGING' | 'DESIGN' | 'RESEARCH' | 'SECURITY' | 'INFRASTRUCTURE' | 'INTEGRATION' | 'TESTING' | 'KNOWLEDGE';

export interface AgentActivity {
  state: AgentState;
  headline: string;
  tool?: string;
  detail?: string;
  since: string | null;
  runId?: string;
  taskId?: string;
  missionId?: string;
  with: string[];
}
export interface Agent {
  id: string;
  name: string;
  slug: string | null;
  character: string;
  color: string;
  title: string;
  tagline: string;
  personality: string;
  specialty: Specialty;
  skills: string[];
  mcpServerIds: string[];
  builtIn: boolean;
  enabled: boolean;
  allowedTools: string[] | null;
  maxRunTokens: number | null;
  maxRunSteps: number | null;
  model: string | null;
  modelTier: ModelProviderKind | null;
  canMoveCards: boolean;
  autonomous: boolean;
  maxDailyTokens: number | null;
  owner: { id: string; name: string } | null;
  attachedSkills: { id: string; name: string; enabled: boolean }[];
  activity: AgentActivity;
  totals: { runs: number; tokens: number };
}
export interface AgentDetail extends Agent {
  recent: { id: string; title: string; kind: StepKind; status: StepStatus; endedAt: string | null; createdAt: string; mission: { id: string; goal: string; projectId: string } }[];
}
export interface AgentTeam { id: string; name: string; description: string; members: { agentId: string; isLead: boolean }[] }
export interface Crew { agents: Agent[]; teams: AgentTeam[]; tools: string[]; characters: string[] }

export type AgentInput = Partial<Pick<Agent, 'name' | 'character' | 'color' | 'title' | 'tagline' | 'personality' | 'specialty' | 'skills' | 'mcpServerIds'>> & {
  policy?: { enabled?: boolean; allowedTools?: string[]; maxRunTokens?: number | null; maxRunSteps?: number | null; model?: string | null; modelTier?: ModelProviderKind | null; maxDailyTokens?: number | null };
};

export type MissionStatus = 'PLANNING' | 'PLAN_READY' | 'RUNNING' | 'PAUSED' | 'BLOCKED' | 'AWAITING_REVIEW' | 'TAKEN_OVER' | 'COMPLETED' | 'CANCELLED';
export type StepKind = 'PLAN' | 'WORK' | 'FIX' | 'REVIEW';
export type StepStatus = 'PENDING' | 'RUNNING' | 'DONE' | 'FAILED' | 'SKIPPED';
export interface CrewMember { agentId: string; name: string; slug: string; title: string; specialty: Specialty; isLead: boolean; canWrite: boolean }

export interface MissionSummary {
  id: string; goal: string; status: MissionStatus; projectId: string; taskId: string; createdById: string | null; model: string | null; crew: CrewMember[];
  blockedReason: string | null; summary: string | null; createdAt: string; updatedAt: string; endedAt: string | null;
  project: { name: string }; steps: { status: StepStatus; kind: StepKind }[];
}
export interface MissionRun {
  id: string; status: string; activity: string | null; model: string | null; inputTokens: number; outputTokens: number; totalTokens: number;
  startedAt: string | null; endedAt: string | null; error: string | null;
  clarifications: { id: string; question: string }[];
  approvals: { id: string; action: string; summary: string; detail: string | null }[];
}
export interface MissionStep {
  id: string; key: string; kind: StepKind; title: string; brief: string; agentId: string; dependsOn: string[]; files: string[]; status: StepStatus; attempts: number; error: string | null;
  result: { /** Who did it by hand, when no agent did. */ by?: string; report?: string; changedFiles?: string[]; unfinished?: boolean; verdict?: 'approve' | 'request_changes' | 'none'; issues?: string[] };
  runs: MissionRun[];
}
export interface MissionEvent { id: string; at: string; type: string; agentId: string | null; message: string }
export interface Mission extends Omit<MissionSummary, 'steps'> {
  steps: MissionStep[];
  events: MissionEvent[];
  checks: { command: string | null; passed: boolean | null; exitCode: number | null; output: string } | null;
  branch: string | null;
  workspace: { repoPath: string; kind: 'local' | 'existing' | 'github'; baseBranch: string } | null;
  resultUrl: string | null;
  maxTokens: number; maxRuns: number; maxMinutes: number; startedAt: string | null;
  files: { path: string; added: number; removed: number }[];
  usage: { tokens: number; runs: number };
  /** Set while a person works on it themselves. `dir` is null until the folder is ready. */
  takeover: { byId: string; byName: string; at: string; dir: string | null } | null;
  lineComments: LineComment[];
}
export interface LineComment {
  id: string; path: string; line: number; oldSide: boolean; quote: string; body: string; author: string; authorId: string; createdAt: string;
  /** The step it was sent with. Null: not sent yet. */
  stepKey: string | null;
  resolvedAt: string | null;
  /** What became of the line since. `nowLine` is where it is now. */
  now: 'same' | 'changed' | 'removed'; nowLine: number | null;
}
export interface TakeoverFiles { files: { path: string; changed: boolean }[]; deleted: string[]; cut: boolean }
export interface MissionInput { projectId: string; goal: string; teamId?: string; approvePlan?: boolean; maxTokens?: number; model?: { tier: ModelProviderKind; name: string } }

const get = async <T>(url: string): Promise<T> => (await api.get(url)).data.data;
const post = async <T = void>(url: string, body: object = {}): Promise<T> => (await api.post(url, body)).data.data;

export const getCrew = () => get<Crew>('/crew');
export const getAgent = (id: string) => get<AgentDetail>(`/crew/agents/${id}`);
export const createAgent = (input: AgentInput & { name: string }) => post<Agent>('/crew/agents', input);
export const updateAgent = async (id: string, input: AgentInput): Promise<Agent> => (await api.patch(`/crew/agents/${id}`, input)).data.data;
export const removeAgent = async (id: string): Promise<{ removed: boolean }> => (await api.delete(`/crew/agents/${id}`)).data.data;
export const saveTeam = async (id: string | null, input: { name: string; description?: string; memberIds: string[]; leadId: string }): Promise<AgentTeam> =>
  id ? (await api.put(`/crew/teams/${id}`, input)).data.data : post('/crew/teams', input);
export const deleteTeam = async (id: string): Promise<void> => { await api.delete(`/crew/teams/${id}`); };

export const listMissions = () => get<MissionSummary[]>('/missions');
export const getMission = (id: string) => get<Mission>(`/missions/${id}`);
export const getMissionDiff = (id: string) => get<{ text: string; cut: boolean }>(`/missions/${id}/diff`);
export const startMission = (input: MissionInput) => post<{ id: string }>('/missions', input);
export const missionAction = (id: string, action: 'pause' | 'resume' | 'cancel' | 'accept-plan' | 'retry' | 'review-as-is', body: object = {}) => post(`/missions/${id}/${action}`, body);
export const decideMission = (id: string, decision: 'accept' | 'changes' | 'discard', comment?: string) => post<{ message: string; url: string | null }>(`/missions/${id}/decide`, { decision, ...(comment ? { comment } : {}) });

export const takeOverMission = (id: string) => post<{ dir: string; notes: string[] }>(`/missions/${id}/take-over`);
export const handBackMission = (id: string, input: { note?: string; finished?: string[] }) => post<{ files: string[] }>(`/missions/${id}/hand-back`, input);
export const listTakeoverFiles = (id: string) => get<TakeoverFiles>(`/missions/${id}/files`);
export const readTakeoverFile = async (id: string, path: string): Promise<{ path: string; content: string; version: string }> => (await api.get(`/missions/${id}/file`, { params: { path } })).data.data;
/** `content` null deletes the file, `version` null creates it. */
export const writeTakeoverFile = async (id: string, input: { path: string; content: string | null; version: string | null }): Promise<{ path: string; version: string | null }> => (await api.put(`/missions/${id}/file`, input)).data.data;
export const addLineComment = (id: string, input: { path: string; line: number; oldSide?: boolean; body: string }) => post<LineComment>(`/missions/${id}/comments`, input);
export const removeLineComment = async (id: string, commentId: string): Promise<void> => { await api.delete(`/missions/${id}/comments/${commentId}`); };
export const settleLineComment = async (id: string, commentId: string, settled: boolean): Promise<void> => { await api.patch(`/missions/${id}/comments/${commentId}`, { settled }); };

import api from './client';

/**
 * A skill pack (the agent "crew"): persona + tool subset + model. Org-scoped.
 * Routed to a task via Task.skillId to shape how an agent works it.
 */
export interface AgentSkill {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  persona: string;
  allowedTools: string[] | null;
  model: string | null;
  version: number;
  createdBy: { id: string; name: string } | null;
  /** Agents that work with it on every run. */
  agents: { agent: { id: string; name: string; agentProfile: { character: string; color: string } | null } }[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SkillInput {
  name: string;
  slug?: string;
  description?: string | null;
  persona: string;
  allowedTools?: string[] | null;
  model?: string | null;
  enabled?: boolean;
}

export async function listSkills(): Promise<AgentSkill[]> {
  const { data } = await api.get('/agent-skills');
  return data.data;
}

export interface SkillVersion {
  id: string;
  version: number;
  createdAt: string;
  changedBy: { id: string; name: string } | null;
  snapshot: { name: string; description: string | null; persona: string; allowedTools: string[] | null; model: string | null };
}

export async function listSkillVersions(id: string): Promise<SkillVersion[]> {
  const { data } = await api.get(`/agent-skills/${id}/versions`);
  return data.data;
}

export async function createSkill(input: SkillInput): Promise<AgentSkill> {
  const { data } = await api.post('/agent-skills', input);
  return data.data;
}

export async function updateSkill(id: string, input: Partial<SkillInput>): Promise<AgentSkill> {
  const { data } = await api.patch(`/agent-skills/${id}`, input);
  return data.data;
}

export async function deleteSkill(id: string): Promise<void> {
  await api.delete(`/agent-skills/${id}`);
}

/** A skill drafted from what people corrected. It does nothing until the overseer approves it. */
export interface SkillSuggestion {
  id: string; name: string; persona: string; createdAt: string; fromPrivateWork: boolean;
  agent: { id: string; name: string; character: string | null; color: string | null };
  /** Text, link and author are null when you are not on the project it was said in. */
  corrections: { id: string; source: string; text: string | null; link: string | null; author: string | null; at: string }[];
}
export const listSkillSuggestions = async (): Promise<SkillSuggestion[]> => (await api.get('/skill-suggestions')).data.data;
export const approveSkillSuggestion = async (id: string, input: { name: string; persona: string; addToSkillId?: string }): Promise<{ skillId: string }> => (await api.post(`/skill-suggestions/${id}/approve`, input)).data.data;
export const dismissSkillSuggestion = async (id: string): Promise<void> => { await api.post(`/skill-suggestions/${id}/dismiss`); };

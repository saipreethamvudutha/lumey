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

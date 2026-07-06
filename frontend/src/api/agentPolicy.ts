import api from './client';

/** An agent's effective governance policy (always fully defaulted by the server). */
export interface EffectivePolicy {
  enabled: boolean;
  /** If set, the only tools the agent may use; null = all tools. */
  allowedTools: string[] | null;
  maxRunTokens: number | null;
  maxRunSteps: number | null;
  /** Sub-agent (delegate) worker ceilings; null = runtime defaults (60k / 8). */
  subAgentMaxTokens: number | null;
  subAgentMaxSteps: number | null;
  model: string | null;
}

export async function getAgentPolicy(agentId: string): Promise<EffectivePolicy> {
  const { data } = await api.get(`/agents/${agentId}/policy`);
  return data.data;
}

/** Patch shape for PUT — omitted fields are left unchanged. */
export interface AgentPolicyInput {
  enabled?: boolean;
  allowedTools?: string[] | null;
  maxRunTokens?: number | null;
  maxRunSteps?: number | null;
  subAgentMaxTokens?: number | null;
  subAgentMaxSteps?: number | null;
  model?: string | null;
}

/** One immutable snapshot from the policy's change history (PR4). */
export interface PolicyVersion {
  id: string;
  version: number;
  snapshot: EffectivePolicy;
  createdAt: string;
  changedBy: { id: string; name: string | null } | null;
}

export async function updateAgentPolicy(agentId: string, input: AgentPolicyInput) {
  const { data } = await api.put(`/agents/${agentId}/policy`, input);
  return data.data;
}

/** The policy's change history, newest first ([] if no policy was ever set). */
export async function getAgentPolicyVersions(agentId: string): Promise<PolicyVersion[]> {
  const { data } = await api.get(`/agents/${agentId}/policy/versions`);
  return data.data;
}

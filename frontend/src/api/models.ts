import api from './client';

export type ModelProviderKind = 'LOCAL' | 'SELF_HOSTED' | 'FRONTIER';

/** A redacted description of a model tier (local / self-hosted / frontier). */
export interface ModelProvider {
  id: string;
  kind: ModelProviderKind;
  label: string;
  model: string | null;
  endpoint: string | null;
  requiresKey: boolean;
  configured: boolean;
  isDefault: boolean;
}

/** The configured model tiers + which is the default (no secrets). */
export async function listModelProviders(): Promise<ModelProvider[]> {
  const { data } = await api.get('/models/providers');
  return data.data;
}

export type ProviderHealthStatus = 'healthy' | 'reachable' | 'auth_failed' | 'unreachable';

export interface ProviderHealth {
  status: ProviderHealthStatus;
  httpStatus?: number;
  latencyMs?: number;
  detail?: string;
  /** Whether agents can use the model there. Null when the server could not be asked. */
  readiness?: ModelReadiness | null;
}

export interface ModelReadiness {
  /** Tokens for prompt and reply together; null = the server does not say. */
  contextWindow: number | null;
  promptTokens: number | null;
  modelMax: number | null;
  supportsTools: boolean | null;
  /** Share of the loaded model in graphics memory, 0-100; null = not loaded or not said. */
  gpuPercent: number | null;
  warnings: string[];
}

/** Probe a tier's endpoint — is it reachable, and does the key work? */
export async function checkProvider(id: string): Promise<ProviderHealth> {
  const { data } = await api.post(`/models/providers/${id}/check`, {});
  return data.data;
}

import api from './client';

/** ─── AI Gateway 2.0 (PR6) — route policies, request log, spend rollup ─── */

export type TierKind = 'LOCAL' | 'SELF_HOSTED' | 'FRONTIER';

export interface RouteTarget {
  kind: TierKind;
  /** Pin a model; omitted = the tier's default. */
  model?: string;
}

export interface RoutePolicy {
  id: string;
  name: string;
  enabled: boolean;
  matchRules: { taskType?: string; priority?: string; projectId?: string; agentId?: string; labels?: string[] };
  orderedTargets: RouteTarget[];
  /**
   * `strict`: when true the run must NOT silently leave this policy's declared
   * targets — a budget/health failure is a hard error unless one of the policy's
   * own ordered targets can take it. See docs/modules/MODEL-ROUTING.md.
   */
  fallbackRules: { onUnreachable?: 'next-target' | 'stay'; strict?: boolean };
  budgetRules: { monthlyUsdMicros?: number; perAgentMonthlyUsdMicros?: number };
  createdAt: string;
  updatedAt: string;
}

export type RoutePolicyInput = Omit<Partial<RoutePolicy>, 'id' | 'createdAt' | 'updatedAt'> & {
  name: string;
  orderedTargets: RouteTarget[];
};

/** The explain trail persisted with every model request. */
export interface RouteDecision {
  source: 'route-policy' | 'agent-policy' | 'default' | 'fallback' | string;
  reason: string;
  policyId?: string | null;
  policyName?: string | null;
  candidatesTried?: string[];
  fallback?: { from: string; to: string; reason: string } | null;
}

export interface GatewayRequestRow {
  id: string;
  runId: string | null;
  providerKind: string;
  model: string;
  outcome: 'ok' | 'error';
  routeDecision: RouteDecision;
  latencyMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  /** Subset of inputTokens served from cache. null = the provider reported no
   *  cache detail, which is not the same as 0 (a reported miss). */
  cachedInputTokens: number | null;
  /** USD micros; null = pricing unknown (never guessed). Sovereign tiers are 0. */
  estimatedCostUsdMicros: number | null;
  createdAt: string;
}

interface Bucket {
  requests: number;
  errors: number;
  fallbacks: number;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  /** Input tokens on the requests that reported cache detail — the correct
   *  denominator for a hit rate. Dividing by total `inputTokens` understates it
   *  whenever some providers report and others do not. */
  cacheEligibleInputTokens: number;
  /** Requests whose provider reported cache detail. 0 of 0 reported means
   *  "not visible", not "not cached". */
  cacheReportedRequests: number;
  costUsdMicros: number;
  unpricedRequests: number;
}

export interface GatewaySummary {
  windowDays: number;
  total: Bucket;
  byKind: (Bucket & { kind: string })[];
  byModel: (Bucket & { model: string })[];
  dailyCost: { date: string; usdMicros: number }[];
  budget: {
    allowed: boolean;
    reason: string | null;
    orgSpendUsdMicros: number;
    orgLimitUsdMicros: number | null;
    agentSpendUsdMicros: number | null;
    agentLimitUsdMicros: number | null;
    unpricedRequests: number;
  };
}

export async function listRoutePolicies(): Promise<RoutePolicy[]> {
  const { data } = await api.get('/gateway/route-policies');
  return data.data;
}

export async function createRoutePolicy(input: RoutePolicyInput): Promise<RoutePolicy> {
  const { data } = await api.post('/gateway/route-policies', input);
  return data.data;
}

export async function updateRoutePolicy(id: string, input: Partial<RoutePolicyInput>): Promise<RoutePolicy> {
  const { data } = await api.patch(`/gateway/route-policies/${id}`, input);
  return data.data;
}

export async function deleteRoutePolicy(id: string): Promise<void> {
  await api.delete(`/gateway/route-policies/${id}`);
}

export async function listGatewayRequests(params: { days?: number; limit?: number } = {}): Promise<GatewayRequestRow[]> {
  const { data } = await api.get('/gateway/requests', { params });
  return data.data;
}

export async function getGatewaySummary(days = 30): Promise<GatewaySummary> {
  const { data } = await api.get('/gateway/summary', { params: { days } });
  return data.data;
}

/** Render USD micros as dollars — "unpriced" stays visible, never $0.00. */
export function fmtUsdMicros(micros: number | null | undefined): string {
  if (micros == null) return '—';
  const usd = micros / 1_000_000;
  if (usd === 0) return '$0';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

/** ─── Per-org provider connections (DB-backed, key sealed server-side) ─── */

export interface ProviderConnection {
  kind: TierKind;
  baseUrl: string | null;
  model: string;
  /** The key itself never leaves the server. */
  hasApiKey: boolean;
  enabled: boolean;
  /**
   * Provider admission control: at most this many in-flight model requests to
   * this provider from one process (backpressure above it). Null = the env
   * default / unlimited. See docs/modules/CONCURRENCY.md.
   */
  maxConcurrentRequests: number | null;
  updatedAt: string;
}

/** The main connection of each tier. */
export async function listProviderConnections(): Promise<ProviderConnection[]> {
  return (await listConnections()).filter((c) => c.main);
}

export async function saveProviderConnection(
  kind: TierKind,
  input: { baseUrl?: string | null; model: string; apiKey?: string | null; enabled?: boolean; maxConcurrentRequests?: number | null },
): Promise<ProviderConnection> {
  const { data } = await api.put(`/gateway/providers/${kind}`, input);
  return data.data;
}

export async function deleteProviderConnection(kind: TierKind): Promise<void> {
  await api.delete(`/gateway/providers/${kind}`);
}

/** What happens when a local run gets stuck: come back to you, ask first, or move by itself. */
export type ApiFallbackMode = 'off' | 'ask' | 'auto';

export async function getApiFallback(): Promise<ApiFallbackMode> {
  const { data } = await api.get('/gateway/api-fallback');
  return data.data.mode;
}

export async function setApiFallback(mode: ApiFallbackMode): Promise<ApiFallbackMode> {
  const { data } = await api.put('/gateway/api-fallback', { mode });
  return data.data.mode;
}

/** ─── Further connections: more than one paid provider at a time ─── */

/** Millionths of a dollar for a million tokens, as the server keeps it. */
export interface Price { input: number; output: number; cached: number | null }
export interface Connection extends ProviderConnection {
  id: string;
  /** The one its tier uses when nobody names another. */
  main: boolean;
  label: string | null;
  /** Steps in when the main one of its tier cannot be reached or has no budget left. */
  backup: boolean;
  price: Price | null;
}
export interface ConnectionInput {
  kind?: 'SELF_HOSTED' | 'FRONTIER';
  label: string | null;
  baseUrl: string;
  model: string;
  /** Left out: keep the saved one. */
  apiKey?: string;
  enabled?: boolean;
  backup?: boolean;
  price?: Price | null;
  maxConcurrentRequests?: number | null;
}
export const listConnections = async (): Promise<Connection[]> => (await api.get('/gateway/providers')).data.data;
export const saveConnection = async (id: string | null, input: ConnectionInput): Promise<Connection> => {
  if (!id) return (await api.post('/gateway/connections', input)).data.data;
  const { kind: _kind, ...rest } = input;
  return (await api.put(`/gateway/connections/${id}`, rest)).data.data;
};
export const removeConnection = async (id: string): Promise<void> => { await api.delete(`/gateway/connections/${id}`); };
export interface ConnectionCheck { status: string; latencyMs?: number | null; detail?: string | null; readiness: { warnings: string[] } | null }
export const checkConnection = async (id: string): Promise<ConnectionCheck> => (await api.post(`/gateway/connections/${id}/check`)).data.data;

/** ─── Limits, and who used what ─── */

export type LimitScope = 'ORGANIZATION' | 'PROJECT' | 'TEAM' | 'PERSON' | 'AGENT';
export interface LimitNumbers { monthlyUsdMicros: number | null; monthlyTokens: number | null; requestsPerMinute: number | null; tokensPerMinute: number | null }
export interface GatewayLimit extends LimitNumbers {
  id: string; scope: LimitScope; scopeId: string; name: string; enabled: boolean;
  used: { usdMicros: number; tokens: number; requestsThisMinute: number; tokensThisMinute: number };
}
export interface UsageRow { id: string | null; name: string; requests: number; tokens: number; usdMicros: number }
export const listLimits = async (): Promise<GatewayLimit[]> => (await api.get('/gateway/limits')).data.data;
export const saveLimit = async (input: { scope: LimitScope; scopeId?: string; enabled?: boolean } & Partial<LimitNumbers>): Promise<GatewayLimit> => (await api.put('/gateway/limits', input)).data.data;
export const removeLimit = async (id: string): Promise<void> => { await api.delete(`/gateway/limits/${id}`); };
export const getUsageBy = async (by: Exclude<LimitScope, 'ORGANIZATION'>, days: number): Promise<UsageRow[]> => (await api.get('/gateway/usage', { params: { by, days } })).data.data;

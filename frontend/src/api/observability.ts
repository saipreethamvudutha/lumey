import api from './client';

/** The runtime KPI rollup (PR3) — feeds the Observability page + dashboard KPIs. */
export interface ObservabilitySummary {
  windowDays: number;
  runs: {
    total: number;
    active: number;
    succeeded: number;
    failed: number;
    cancelled: number;
    /** succeeded / (succeeded + failed); null when nothing finished yet. */
    successRate: number | null;
  };
  duration: { medianSeconds: number | null; p95Seconds: number | null };
  queueWait: { medianSeconds: number | null; p95Seconds: number | null };
  tokens: { input: number; output: number; total: number };
  hitl: { pendingApprovals: number; pendingClarifications: number };
  byModel: {
    model: string;
    runs: number;
    failed: number;
    medianSeconds: number | null;
    tokens: number;
  }[];
}

export async function getObservabilitySummary(days = 7): Promise<ObservabilitySummary> {
  const { data } = await api.get('/observability/summary', { params: { days } });
  return data.data;
}

/** ─── Live contention snapshot (/observability/concurrency) ─── */

export interface ProviderPressure {
  kind: 'LOCAL' | 'SELF_HOSTED' | 'FRONTIER';
  /** Live model requests in flight to this provider (this replica). */
  inflight: number;
  /** Requests waiting for a provider slot. */
  queued: number;
  maxConcurrent: number | null;
  circuit: 'closed' | 'open' | 'half-open';
  saturated: boolean;
}

export interface ProjectConcurrency {
  projectId: string;
  projectName: string;
  /** RUNNING + QUEUED-but-leased (mid-setup). */
  active: number;
  /** QUEUED with no live lease — waiting for a slot. */
  queued: number;
  maxConcurrentRuns: number | null;
  atProjectCap: boolean;
}

export interface ConcurrencySnapshot {
  org: { active: number; queued: number; maxConcurrentRuns: number | null; atOrgCap: boolean };
  projects: ProjectConcurrency[];
  /** Live provider capacity/breaker state (this replica). Empty until traffic flows. */
  providers: ProviderPressure[];
}

export async function getConcurrencySnapshot(): Promise<ConcurrencySnapshot> {
  const { data } = await api.get('/observability/concurrency');
  return data.data;
}

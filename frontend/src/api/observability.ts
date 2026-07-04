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

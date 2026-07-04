/**
 * Observability summary (PR3) — the Prisma-computed rollup behind the
 * Observability page and the dashboard KPI row: Success Rate, Median/P95
 * Duration, queue wait, token volume, failures, per-model health.
 *
 * Prometheus (/metrics) answers "graph this over time in Grafana"; THIS
 * answers "what should the product UI show right now" — computed from the
 * durable rows so it's correct across restarts and respects the same
 * visibility scoping as the Fleet (org boundary + membership).
 *
 * Percentiles are computed in-process over the window's runs. Fine at
 * thousands of runs per window; when a deployment outgrows that, this is the
 * seam to swap for a SQL percentile_cont.
 */
import prisma from '../config/database';
import { RunStatus } from '@prisma/client';
import { runScope, type FleetViewer } from './fleet.service';

export interface ObservabilitySummary {
  windowDays: number;
  runs: {
    total: number;
    active: number;
    succeeded: number;
    failed: number;
    cancelled: number;
    /** succeeded / (succeeded + failed); null when nothing finished. Cancelled excluded — a human stop is not a quality signal. */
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

const ACTIVE: RunStatus[] = [
  RunStatus.QUEUED, RunStatus.RUNNING, RunStatus.PAUSED,
  RunStatus.AWAITING_INPUT, RunStatus.AWAITING_REVIEW, RunStatus.BLOCKED,
];

/** Nearest-rank percentile over an unsorted sample. Null for an empty one. */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[rank];
}

const EMPTY: Omit<ObservabilitySummary, 'windowDays'> = {
  runs: { total: 0, active: 0, succeeded: 0, failed: 0, cancelled: 0, successRate: null },
  duration: { medianSeconds: null, p95Seconds: null },
  queueWait: { medianSeconds: null, p95Seconds: null },
  tokens: { input: 0, output: 0, total: 0 },
  hitl: { pendingApprovals: 0, pendingClarifications: 0 },
  byModel: [],
};

export async function getObservabilitySummary(
  viewer: FleetViewer,
  days = 7,
): Promise<ObservabilitySummary> {
  const windowDays = Math.min(Math.max(Math.floor(days) || 7, 1), 90);
  const where = await runScope(viewer);
  if (!where) return { windowDays, ...EMPTY };

  const since = new Date(Date.now() - windowDays * 86_400_000);
  const [runs, pendingApprovals, pendingClarifications] = await Promise.all([
    prisma.agentRun.findMany({
      where: { ...where, createdAt: { gte: since } },
      select: {
        status: true, createdAt: true, startedAt: true, endedAt: true,
        model: true, inputTokens: true, outputTokens: true, totalTokens: true,
      },
    }),
    prisma.runApprovalRequest.count({ where: { status: 'PENDING', run: where } }),
    prisma.runClarificationRequest.count({ where: { status: 'PENDING', run: where } }),
  ]);

  const count = (s: RunStatus) => runs.filter((r) => r.status === s).length;
  const succeeded = count(RunStatus.SUCCEEDED);
  const failed = count(RunStatus.FAILED);
  const cancelled = count(RunStatus.CANCELLED);
  const active = runs.filter((r) => ACTIVE.includes(r.status)).length;
  const finished = succeeded + failed;

  const durations = runs
    .filter((r) => r.startedAt && r.endedAt)
    .map((r) => (r.endedAt!.getTime() - r.startedAt!.getTime()) / 1000);
  const queueWaits = runs
    .filter((r) => r.startedAt)
    .map((r) => Math.max(0, (r.startedAt!.getTime() - r.createdAt.getTime()) / 1000));

  // Per-model health, busiest first, top 8.
  const byModelMap = new Map<string, { runs: number; failed: number; durations: number[]; tokens: number }>();
  for (const r of runs) {
    const key = r.model ?? 'unspecified';
    const m = byModelMap.get(key) ?? { runs: 0, failed: 0, durations: [], tokens: 0 };
    m.runs++;
    if (r.status === RunStatus.FAILED) m.failed++;
    if (r.startedAt && r.endedAt) m.durations.push((r.endedAt.getTime() - r.startedAt.getTime()) / 1000);
    m.tokens += r.totalTokens;
    byModelMap.set(key, m);
  }
  const byModel = [...byModelMap.entries()]
    .map(([model, m]) => ({
      model,
      runs: m.runs,
      failed: m.failed,
      medianSeconds: percentile(m.durations, 50),
      tokens: m.tokens,
    }))
    .sort((a, b) => b.runs - a.runs)
    .slice(0, 8);

  return {
    windowDays,
    runs: {
      total: runs.length,
      active,
      succeeded,
      failed,
      cancelled,
      successRate: finished > 0 ? succeeded / finished : null,
    },
    duration: { medianSeconds: percentile(durations, 50), p95Seconds: percentile(durations, 95) },
    queueWait: { medianSeconds: percentile(queueWaits, 50), p95Seconds: percentile(queueWaits, 95) },
    tokens: {
      input: runs.reduce((n, r) => n + r.inputTokens, 0),
      output: runs.reduce((n, r) => n + r.outputTokens, 0),
      total: runs.reduce((n, r) => n + r.totalTokens, 0),
    },
    hitl: { pendingApprovals, pendingClarifications },
    byModel,
  };
}

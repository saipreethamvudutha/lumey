/**
 * Gateway audit — the model-request flight recorder (PR6).
 *
 * One row per inference: which tier and model served it, the outcome, the
 * explainable route decision that sent it there, latency, tokens, and the
 * estimated cost in USD micros. This is the durable source for the Gateway
 * page's charts, the Cost KPI, budget accounting, and "why did this request
 * go to FRONTIER?".
 *
 * The write is FIRE-AND-FORGET and defensive: the gateway must never fail a
 * run because its own audit write failed (same contract as the PR3 metrics
 * recorders). Callers pass a fully-assembled record; this module owns only
 * persistence + reads.
 */
import prisma from '../config/database';
import { logger } from '../lib/logger';

/** The explain trail attached to every request (shape owned by routingPolicy.ts). */
export interface RouteDecisionRecord {
  /** Where the choice came from: route-policy | agent-policy | default | fallback. */
  source: string;
  /** Human-readable one-liner: "policy 'frontier-for-risky' rule taskType=SECURITY". */
  reason: string;
  /** The matched ModelRoutePolicy, when one applied. */
  policyId?: string | null;
  policyName?: string | null;
  /** Tiers tried before this one answered (fallback trail). */
  candidatesTried?: string[];
  /** Set when the request landed somewhere other than the first choice. */
  fallback?: { from: string; to: string; reason: string } | null;
}

export interface ModelRequestRecord {
  organizationId: string;
  runId?: string | null;
  providerKind: string;
  model: string;
  outcome: 'ok' | 'error';
  routeDecision: RouteDecisionRecord;
  latencyMs?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  /** Subset of `inputTokens` served from the provider's cache. Null = the
   *  provider reported no cache detail, which is not the same as zero. */
  cachedInputTokens?: number | null;
  estimatedCostUsdMicros?: number | null;
  /** Who it was for. */
  agentId?: string | null;
  projectId?: string | null;
  teamId?: string | null;
  requestedById?: string | null;
  /** The connection's name, when its tier has several. */
  connection?: string | null;
}

/** Recent request rows, newest first — the Gateway page's log table. */
export async function listModelRequests(
  organizationId: string,
  opts: { days?: number; limit?: number } = {},
) {
  const days = Math.min(Math.max(opts.days ?? 7, 1), 90);
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  return prisma.modelRequestLog.findMany({
    where: { organizationId, createdAt: { gte: since } },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
}

/** Nearest-rank percentile (same seam as observability.service). */
function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

/**
 * The Gateway dashboard rollup: totals + per-tier and per-model breakdowns
 * (requests, errors, latency p50/p95, tokens, estimated cost) and a per-day
 * cost series for the spend chart. In-process aggregation over the window's
 * rows — same scale posture as the observability summary (SQL when it hurts).
 */
export async function getGatewaySummary(organizationId: string, days = 30) {
  const windowDays = Math.min(Math.max(days, 1), 90);
  const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
  const rows = await prisma.modelRequestLog.findMany({
    where: { organizationId, createdAt: { gte: since } },
    select: {
      providerKind: true, model: true, outcome: true, latencyMs: true,
      inputTokens: true, outputTokens: true, cachedInputTokens: true, estimatedCostUsdMicros: true,
      routeDecision: true, createdAt: true,
    },
  });

  type Bucket = {
    requests: number; errors: number; latencies: number[];
    inputTokens: number; outputTokens: number;
    cachedInputTokens: number; cacheEligibleInputTokens: number; cacheReportedRequests: number;
    costUsdMicros: number; unpricedRequests: number;
    fallbacks: number;
  };
  const mkBucket = (): Bucket => ({ requests: 0, errors: 0, latencies: [], inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheEligibleInputTokens: 0, cacheReportedRequests: 0, costUsdMicros: 0, unpricedRequests: 0, fallbacks: 0 });
  const total = mkBucket();
  const byKind = new Map<string, Bucket>();
  const byModel = new Map<string, Bucket>();
  const dailyCost = new Map<string, number>();

  for (const r of rows) {
    const buckets = [
      total,
      byKind.get(r.providerKind) ?? byKind.set(r.providerKind, mkBucket()).get(r.providerKind)!,
      byModel.get(r.model) ?? byModel.set(r.model, mkBucket()).get(r.model)!,
    ];
    const decision = r.routeDecision as { fallback?: unknown } | null;
    for (const b of buckets) {
      b.requests += 1;
      if (r.outcome === 'error') b.errors += 1;
      if (r.latencyMs != null) b.latencies.push(r.latencyMs);
      b.inputTokens += r.inputTokens ?? 0;
      b.outputTokens += r.outputTokens ?? 0;
      // Counted separately from the sum: a 0% hit rate over rows where the
      // provider never reported cache detail means "we cannot see", not "the
      // cache is missing". Collapsing them would let a provider that reports
      // nothing look identical to one that caches nothing.
      if (r.cachedInputTokens != null) {
        b.cachedInputTokens += r.cachedInputTokens;
        b.cacheEligibleInputTokens += r.inputTokens ?? 0;
        b.cacheReportedRequests += 1;
      }
      if (r.estimatedCostUsdMicros != null) b.costUsdMicros += r.estimatedCostUsdMicros;
      else b.unpricedRequests += 1;
      if (decision?.fallback) b.fallbacks += 1;
    }
    const day = r.createdAt.toISOString().slice(0, 10);
    dailyCost.set(day, (dailyCost.get(day) ?? 0) + (r.estimatedCostUsdMicros ?? 0));
  }

  const summarize = (b: Bucket) => ({
    requests: b.requests,
    errors: b.errors,
    fallbacks: b.fallbacks,
    latencyP50Ms: percentile(b.latencies, 50),
    latencyP95Ms: percentile(b.latencies, 95),
    inputTokens: b.inputTokens,
    outputTokens: b.outputTokens,
    cachedInputTokens: b.cachedInputTokens,
    cacheEligibleInputTokens: b.cacheEligibleInputTokens,
    cacheReportedRequests: b.cacheReportedRequests,
    costUsdMicros: b.costUsdMicros,
    unpricedRequests: b.unpricedRequests,
  });

  return {
    windowDays,
    total: summarize(total),
    byKind: [...byKind.entries()].map(([kind, b]) => ({ kind, ...summarize(b) })),
    byModel: [...byModel.entries()]
      .map(([model, b]) => ({ model, ...summarize(b) }))
      .sort((a, b) => b.requests - a.requests)
      .slice(0, 8),
    dailyCost: [...dailyCost.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, usdMicros]) => ({ date, usdMicros })),
  };
}

/**
 * Persist one model-request row. Never throws — a failed audit write logs a
 * warning and the run continues.
 */
export function logModelRequest(record: ModelRequestRecord): void {
  void prisma.modelRequestLog
    .create({
      data: {
        organizationId: record.organizationId,
        runId: record.runId ?? null,
        providerKind: record.providerKind,
        model: record.model,
        outcome: record.outcome,
        routeDecision: record.routeDecision as object,
        latencyMs: record.latencyMs ?? null,
        inputTokens: record.inputTokens ?? null,
        outputTokens: record.outputTokens ?? null,
        cachedInputTokens: record.cachedInputTokens ?? null,
        estimatedCostUsdMicros: record.estimatedCostUsdMicros ?? null,
        agentId: record.agentId ?? null,
        projectId: record.projectId ?? null,
        teamId: record.teamId ?? null,
        requestedById: record.requestedById ?? null,
        connection: record.connection ?? null,
      },
    })
    .catch((err) => {
      logger.warn({ err, runId: record.runId }, '[gateway] model-request audit write failed — run unaffected');
    });
}

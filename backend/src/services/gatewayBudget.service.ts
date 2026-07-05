/**
 * Gateway budgets (PR6) — spend ceilings for the PAID tier.
 *
 * Budgets live on `ModelRoutePolicy.budgetRules`:
 *   { monthlyUsdMicros?: number, perAgentMonthlyUsdMicros?: number }
 *
 * Semantics, chosen for auditability:
 *  * only FRONTIER spend counts — sovereign tiers are 0 by construction
 *    (modelPricing.ts), so "budget" means "frontier bill";
 *  * across enabled policies the MOST RESTRICTIVE limit wins (an org with
 *    a lax default policy and a strict compliance policy is strict);
 *  * spend windows are calendar months (UTC) — what finance reconciles;
 *  * enforcement degrades gracefully: over-budget requests fall to a
 *    sovereign tier when one exists (the whole point of Lumey), and only
 *    FAIL when the deployment has nothing but frontier.
 *
 * All reads are defensive: a broken budget read allows the request (and logs)
 * rather than bricking every run — spend is still being recorded, and an
 * availability failure of the budget table shouldn't take the fleet down.
 */
import prisma from '../config/database';
import { logger } from '../lib/logger';

export interface BudgetRules {
  monthlyUsdMicros?: number;
  perAgentMonthlyUsdMicros?: number;
}

export interface BudgetStatus {
  /** Whether a FRONTIER request may proceed. */
  allowed: boolean;
  /** Human-readable reason when blocked. */
  reason: string | null;
  /** Month-to-date frontier spend for the org (USD micros). */
  orgSpendUsdMicros: number;
  /** The binding org limit, or null when no policy sets one. */
  orgLimitUsdMicros: number | null;
  /** Month-to-date frontier spend attributed to the agent, when one was asked about. */
  agentSpendUsdMicros: number | null;
  agentLimitUsdMicros: number | null;
  /** Month's frontier requests with UNKNOWN cost (unpriced model) — spend they
   *  represent is invisible to the ceiling, so >0 with a limit set means the
   *  budget can't fully bind. Surfaced amber in the Gateway UI. */
  unpricedRequests: number;
}

/** First moment of the current calendar month, UTC. */
export function monthStartUtc(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** The binding (minimum) limits across the org's enabled policies. */
async function bindingLimits(organizationId: string): Promise<{ org: number | null; perAgent: number | null }> {
  const policies = await prisma.modelRoutePolicy.findMany({
    where: { organizationId, enabled: true },
    select: { budgetRules: true },
  });
  let org: number | null = null;
  let perAgent: number | null = null;
  for (const p of policies) {
    const rules = (p.budgetRules ?? {}) as BudgetRules;
    if (typeof rules.monthlyUsdMicros === 'number' && rules.monthlyUsdMicros >= 0) {
      org = org == null ? rules.monthlyUsdMicros : Math.min(org, rules.monthlyUsdMicros);
    }
    if (typeof rules.perAgentMonthlyUsdMicros === 'number' && rules.perAgentMonthlyUsdMicros >= 0) {
      perAgent = perAgent == null ? rules.perAgentMonthlyUsdMicros : Math.min(perAgent, rules.perAgentMonthlyUsdMicros);
    }
  }
  return { org, perAgent };
}

/** Month-to-date FRONTIER spend for the org (USD micros). */
async function orgFrontierSpend(organizationId: string, since: Date): Promise<number> {
  const sum = await prisma.modelRequestLog.aggregate({
    _sum: { estimatedCostUsdMicros: true },
    where: { organizationId, providerKind: 'FRONTIER', createdAt: { gte: since } },
  });
  return sum._sum.estimatedCostUsdMicros ?? 0;
}

/**
 * Month-to-date FRONTIER spend attributed to one agent. Attribution walks the
 * MONTH'S log rows (not the agent's runs), so requests made this month by a
 * run created LAST month still count — a paused-and-resumed run can't spend
 * past a per-agent ceiling by being old. Bounded by the month's request
 * volume, and the two-step exists because the log deliberately has no FK to
 * runs (audit rows outlive anything).
 */
async function agentFrontierSpend(organizationId: string, agentId: string, since: Date): Promise<number> {
  const rows = await prisma.modelRequestLog.findMany({
    where: { organizationId, providerKind: 'FRONTIER', createdAt: { gte: since }, runId: { not: null } },
    select: { runId: true, estimatedCostUsdMicros: true },
  });
  if (!rows.length) return 0;
  const runIds = [...new Set(rows.map((r) => r.runId as string))];
  const agentRuns = await prisma.agentRun.findMany({
    where: { id: { in: runIds }, agentId, organizationId },
    select: { id: true },
  });
  const mine = new Set(agentRuns.map((r) => r.id));
  return rows.reduce((sum, r) => (mine.has(r.runId as string) ? sum + (r.estimatedCostUsdMicros ?? 0) : sum), 0);
}

/**
 * May a FRONTIER request proceed for this org (and agent)? Consulted by the
 * routing engine before it hands a request to the paid tier.
 */
export async function checkFrontierBudget(organizationId: string, agentId?: string | null): Promise<BudgetStatus> {
  const open: BudgetStatus = {
    allowed: true, reason: null,
    orgSpendUsdMicros: 0, orgLimitUsdMicros: null,
    agentSpendUsdMicros: null, agentLimitUsdMicros: null,
    unpricedRequests: 0,
  };
  try {
    const limits = await bindingLimits(organizationId);
    if (limits.org == null && limits.perAgent == null) return open;

    const since = monthStartUtc();
    const status: BudgetStatus = { ...open };
    // A limit exists — count the month's cost-unknown frontier requests so
    // the UI can warn that the ceiling can't see all spend.
    status.unpricedRequests = await prisma.modelRequestLog.count({
      where: { organizationId, providerKind: 'FRONTIER', createdAt: { gte: since }, estimatedCostUsdMicros: null },
    });

    if (limits.org != null) {
      status.orgLimitUsdMicros = limits.org;
      status.orgSpendUsdMicros = await orgFrontierSpend(organizationId, since);
      if (status.orgSpendUsdMicros >= limits.org) {
        return { ...status, allowed: false, reason: `org frontier budget exhausted (${status.orgSpendUsdMicros}/${limits.org} µUSD this month)` };
      }
    }
    if (limits.perAgent != null && agentId) {
      status.agentLimitUsdMicros = limits.perAgent;
      status.agentSpendUsdMicros = await agentFrontierSpend(organizationId, agentId, since);
      if (status.agentSpendUsdMicros >= limits.perAgent) {
        return { ...status, allowed: false, reason: `agent frontier budget exhausted (${status.agentSpendUsdMicros}/${limits.perAgent} µUSD this month)` };
      }
    }
    return status;
  } catch (err) {
    logger.warn({ err, organizationId }, '[gateway] budget check failed — allowing the request');
    return open;
  }
}

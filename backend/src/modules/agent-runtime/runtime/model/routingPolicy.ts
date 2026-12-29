/**
 * Routing policy engine (PR6) — org-declared rules for WHICH runs use WHICH
 * model tiers, with an explain trail on every decision.
 *
 * A `ModelRoutePolicy` row says: for runs matching `matchRules`, try
 * `orderedTargets` in order, honouring `fallbackRules`. The FIRST enabled
 * policy (oldest first — deterministic, no hidden priority field yet) whose
 * rules all match wins. No match → the pre-PR6 behaviour verbatim (agent's
 * preferred model, else the sovereign-first default), so deployments without
 * policies see zero change.
 *
 * Rule vocabulary (all optional, AND-ed):
 *   taskType  — FEATURE | BUG | CHORE | SPIKE
 *   priority  — P0..P3
 *   projectId — scope a policy to one project
 *   agentId   — scope to one agent
 *   labels    — array; matches when the task carries ANY of them. Risk and
 *               privacy tiers ride here by convention ("risk:high",
 *               "privacy:restricted") — no schema change needed to adopt them.
 *
 * Target shape: { kind: LOCAL|SELF_HOSTED|FRONTIER, model?: string } — tried
 * in order; unconfigured tiers are skipped (recorded in the trail); when
 * fallback probing is on (fallbackRules.onUnreachable !== 'stay'), unreachable
 * tiers fall through to the next target with the reason recorded.
 *
 * EVERY decision — policy-routed or not — returns a `RouteDecisionRecord`
 * that the flight recorder (ModelRequestLog) persists: source, human-readable
 * reason, candidates tried, and the fallback edge if one happened.
 */
import prisma from '../../../../config/database';
import { logger } from '../../../../lib/logger';
import type { RouteDecisionRecord } from '../../../../services/gatewayAudit.service';
import { listModelProviders, selectProvider, type ModelProvider, type ModelProviderKind } from './modelProviders';
import { probeProviderCached } from './modelHealth';
import { checkFrontierBudget } from '../../../../services/gatewayBudget.service';
import { hostedSpendProblem } from '../../../../services/gatewayLimit.service';
import { extraConnections, type ExtraConnection } from '../../../../services/modelProviderConfig.service';
import { estimateCostUsdMicros } from './modelPricing';

export interface RouteRequestContext {
  organizationId: string;
  runId?: string | null;
  agentId?: string | null;
  projectId?: string | null;
  taskType?: string | null;
  priority?: string | null;
  labels?: readonly string[] | null;
  /** The agent's preferred model (AgentPolicy.model) — the no-policy path. */
  preferredModel?: string | null;
  /** The tier that model was chosen from. With it, any model of that tier can be named, not only the tier's default. */
  preferredTier?: ModelProviderKind | null;
  /** The person who asked for the work, and the agent team it belongs to. Limits count by them. */
  requestedById?: string | null;
  teamId?: string | null;
}

export interface MatchRules {
  taskType?: string;
  priority?: string;
  projectId?: string;
  agentId?: string;
  labels?: string[];
}

export interface RouteTarget {
  kind: ModelProviderKind;
  model?: string;
  /** One particular connection of the tier. Left out = the one that has the model, else the main one. */
  connectionId?: string;
}

export interface FallbackRules {
  /** 'next-target' (default): probe each target, fall through when down.
   *  'stay': always use the first configured target, even if unreachable. */
  onUnreachable?: 'next-target' | 'stay';
  /**
   * Strict routing. When true, the policy is CONFINED to its own
   * `orderedTargets`: if none is usable, the run fails loudly rather than
   * silently dropping to default routing or another tier (the sovereign-first
   * default path, budget fallback, or the opt-in health walk). Falling through
   * the policy's OWN listed targets is still allowed — the operator declared
   * them, so that's explicit, not silent. Use this when a project must never
   * leave its declared provider(s) for compliance/data-boundary reasons.
   */
  strict?: boolean;
}

/** A strict route policy matched but none of its declared targets is usable. */
export class RouteStrictError extends Error {
  readonly code = 'ROUTE_STRICT_NO_TARGET';
  constructor(policyName: string, tried: string[]) {
    super(`strict route policy "${policyName}" has no usable declared target (tried: ${tried.join(', ') || 'none'}); fallback to another provider is disabled`);
    this.name = 'RouteStrictError';
  }
}

/** The resolved choice: which tier + model to build, and the explain trail. */
export interface RouteResolution {
  kind: ModelProviderKind;
  /** Model override from the target, or null to use the tier's env model. */
  model: string | null;
  /** Set when it is not the tier's main connection: its name, and the env that reaches it. */
  connection?: { label: string; env: NodeJS.ProcessEnv };
  decision: RouteDecisionRecord;
}

/** Does the policy's matchRules accept this request? All present rules AND. */
export function matchesRules(rules: MatchRules, ctx: RouteRequestContext): boolean {
  if (rules.taskType && rules.taskType !== ctx.taskType) return false;
  if (rules.priority && rules.priority !== ctx.priority) return false;
  if (rules.projectId && rules.projectId !== ctx.projectId) return false;
  if (rules.agentId && rules.agentId !== ctx.agentId) return false;
  if (rules.labels?.length) {
    const have = new Set(ctx.labels ?? []);
    if (!rules.labels.some((l) => have.has(l))) return false;
  }
  return true;
}

/** One-line summary of which rule fields matched — the explain string. */
function describeRules(rules: MatchRules): string {
  const parts = Object.entries(rules)
    .filter(([, v]) => v != null && (!Array.isArray(v) || v.length))
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join('|') : v}`);
  return parts.length ? parts.join(' ') : 'match-all';
}

/** A probed tier is usable if its endpoint answered at all. */
function isUsable(health: { status: string }): boolean {
  return health.status === 'healthy' || health.status === 'reachable';
}

/** One connection a request could go to. */
interface Candidate {
  readonly kind: ModelProviderKind;
  readonly model: string | null;
  /** How it is called in the record of the decision. */
  readonly name: string;
  readonly env: NodeJS.ProcessEnv;
  /** Set for a connection that is not its tier's main one. */
  readonly extra?: ExtraConnection;
}

const extraCandidate = (extra: ExtraConnection): Candidate => ({ kind: extra.kind, model: extra.model, name: `${extra.kind} (${extra.label})`, env: extra.env, extra });

/**
 * The connections that can serve a target, best first: the one it names, or the one that has the
 * model it names, or the tier's main one. After it come connections a person marked as a backup.
 */
function candidatesFor(target: Partial<RouteTarget> & { kind: ModelProviderKind }, providers: readonly ModelProvider[], extras: readonly ExtraConnection[], env: NodeJS.ProcessEnv, backups: boolean): Candidate[] {
  const main = providers.find((p) => p.kind === target.kind && p.configured);
  const ofKind = extras.filter((e) => e.kind === target.kind);
  let first: Candidate | undefined;
  if (target.connectionId) {
    const named = ofKind.find((e) => e.id === target.connectionId);
    if (!named) return []; // it was removed; another company must not quietly take its place
    first = { ...extraCandidate(named), model: target.model ?? named.model };
  } else {
    const owner = target.model && main?.model !== target.model ? ofKind.find((e) => e.model === target.model) : undefined;
    if (owner) first = extraCandidate(owner);
    else if (main) first = { kind: main.kind, model: target.model ?? main.model, name: main.kind, env };
  }
  if (!first) return [];
  return [first, ...(backups ? ofKind.filter((e) => e.backup && e.id !== first.extra?.id).map(extraCandidate) : [])];
}

const resolved = (c: Candidate): Omit<RouteResolution, 'decision'> => ({ kind: c.kind, model: c.model, ...(c.extra ? { connection: { label: c.extra.label, env: c.env } } : {}) });

/** May this request go to a hosted model now? Always yes for the organization's own. */
export async function hostedGate(ctx: RouteRequestContext, c: { kind: ModelProviderKind; model: string | null; env: NodeJS.ProcessEnv }): Promise<{ allowed: boolean; reason: string | null }> {
  if (c.kind !== 'FRONTIER') return { allowed: true, reason: null };
  const budget = await checkFrontierBudget(ctx.organizationId, ctx.agentId);
  if (!budget.allowed || !ctx.organizationId) return budget;
  const problem = await hostedSpendProblem(ctx, estimateCostUsdMicros('FRONTIER', c.model ?? '', 1, 1, 0, c.env) !== null);
  return { allowed: !problem, reason: problem };
}

/** The connection a rule's target names, with its own env; null when it names none that is connected. */
export function connectionFor(target: RouteTarget, providers: readonly ModelProvider[], extras: readonly ExtraConnection[], env: NodeJS.ProcessEnv): Candidate | null {
  return candidatesFor(target, providers, extras, env, false)[0] ?? null;
}

type PolicyRow = {
  id: string;
  name: string;
  matchRules: unknown;
  orderedTargets: unknown;
  fallbackRules: unknown;
};

/**
 * Walk a policy's ordered targets: skip unconfigured tiers, probe (unless
 * 'stay') and fall through unreachable ones. Returns null when NO target is
 * configured — the caller then falls back to the default path so a
 * badly-authored policy can't brick every run it matches.
 */
async function resolveTargets(
  policy: PolicyRow,
  providers: readonly ModelProvider[],
  extras: readonly ExtraConnection[],
  env: NodeJS.ProcessEnv,
  ctx?: RouteRequestContext,
): Promise<RouteResolution | null> {
  const targets = (Array.isArray(policy.orderedTargets) ? policy.orderedTargets : []) as RouteTarget[];
  const fallback = (policy.fallbackRules ?? {}) as FallbackRules;
  const probing = fallback.onUnreachable !== 'stay';
  const strict = fallback.strict === true;
  const tried: string[] = [];

  let firstChoice: Candidate | null = null;
  let firstChoiceBlocked = false;

  for (const target of targets) {
    const candidates = candidatesFor(target, providers, extras, env, !strict);
    if (!candidates.length) {
      tried.push(`${target.kind}:${target.connectionId ? 'connection-gone' : 'unconfigured'}`);
      continue;
    }
    for (const c of candidates) {
      const isFirst = firstChoice == null;
      firstChoice ??= c;
      // Budget gate: the paid tier only proceeds inside its ceiling. A blocked
      // target falls through exactly like an unreachable one — recorded, and the
      // next (sovereign) target picks the request up.
      if (ctx && !(await hostedGate(ctx, c)).allowed) {
        tried.push(`${c.name}:budget-exceeded`);
        if (isFirst) firstChoiceBlocked = true;
        continue;
      }
      if (probing) {
        const health = await probeProviderCached(c.kind, c.env);
        if (!isUsable(health)) {
          tried.push(`${c.name}:${health.status}`);
          continue;
        }
      }
      const fell = firstChoice !== c;
      return {
        ...resolved(c),
        decision: {
          source: 'route-policy',
          reason: `policy "${policy.name}" (${describeRules(policy.matchRules as MatchRules)}) → ${c.name}${target.model ? `:${target.model}` : ''}`,
          policyId: policy.id,
          policyName: policy.name,
          candidatesTried: tried,
          fallback: fell ? { from: firstChoice.name, to: c.name, reason: tried[tried.length - 1] ?? 'unreachable' } : null,
        },
      };
    }
  }

  // Every target unconfigured/unreachable. If at least one was CONFIGURED,
  // use the first configured one anyway (surface a clear model error at
  // request time rather than silently ignoring the policy) — unless it was
  // budget-blocked: a budget must bind, so that case falls to default routing.
  // NOTE this "use it anyway" stays on the policy's OWN declared tier — no
  // provider switch — so it's allowed even under strict routing.
  if (firstChoice && !firstChoiceBlocked) {
    return {
      ...resolved(firstChoice),
      decision: {
        source: 'route-policy',
        reason: `policy "${policy.name}": no target reachable — using ${firstChoice.name} anyway`,
        policyId: policy.id,
        policyName: policy.name,
        candidatesTried: tried,
        fallback: null,
      },
    };
  }
  // Strict routing: the policy matched but its declared targets are all
  // unconfigured or budget-blocked. Do NOT silently drop to default routing (it
  // could pick another provider). Fail loudly so the run surfaces the reason.
  if (strict) {
    throw new RouteStrictError(policy.name, tried);
  }
  logger.warn({ policyId: policy.id, name: policy.name }, '[gateway] route policy has no configured target — falling back to default routing');
  return null;
}

/**
 * The gateway's routing entry point: policy-routed when a rule matches,
 * pre-PR6 behaviour otherwise. Always returns a resolution with an explain
 * trail; throws only when NOTHING is configured at all (same contract as the
 * legacy factory).
 */
export async function resolveRoute(
  ctx: RouteRequestContext,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RouteResolution> {
  const providers = listModelProviders(env);
  const extras = await extraConnections(ctx.organizationId, env);

  // 1. Org route policies, oldest first — first match wins.
  let policies: PolicyRow[] = [];
  try {
    policies = await prisma.modelRoutePolicy.findMany({
      where: { organizationId: ctx.organizationId, enabled: true },
      orderBy: { createdAt: 'asc' },
    });
  } catch (err) {
    // The gateway must route even if the policy read fails — default path.
    logger.warn({ err }, '[gateway] route-policy read failed — using default routing');
  }

  for (const policy of policies) {
    if (!matchesRules((policy.matchRules ?? {}) as MatchRules, ctx)) continue;
    const resolved = await resolveTargets(policy, providers, extras, env, ctx);
    if (resolved) return resolved;
  }

  // 2. No policy matched — the pre-PR6 selection, now with an explain trail.
  // A person picked this model from a tier that is still connected: use exactly that one.
  const wanted = ctx.preferredModel ?? undefined;
  const inTier = ctx.preferredTier && wanted ? candidatesFor({ kind: ctx.preferredTier, model: wanted }, providers, extras, env, true) : [];
  const usual = selectProvider(providers, ctx.preferredModel);
  const owner = wanted && usual?.model !== wanted ? extras.find((e) => e.model === wanted) : undefined;
  const candidates = inTier.length ? inTier
    : owner ? candidatesFor({ kind: owner.kind, connectionId: owner.id }, providers, extras, env, true)
      : usual ? candidatesFor({ kind: usual.kind }, providers, extras, env, true) : [];
  const provider = candidates[0];
  if (!provider) {
    throw new Error('native runtime: no model provider configured (set LUMEY_LOCAL_MODEL, LUMEY_SELFHOSTED_*, or LUMEY_FRONTIER_*)');
  }
  const viaPreference = Boolean(ctx.preferredModel && provider.model === ctx.preferredModel);
  const baseDecision: RouteDecisionRecord = viaPreference
    ? { source: 'agent-policy', reason: `agent prefers ${ctx.preferredModel} → ${provider.name}` }
    : { source: 'default', reason: `${ctx.preferredModel ? `${ctx.preferredModel} is not connected; ` : ''}no policy matched → default tier ${provider.name} (sovereign-first order)` };

  // Budget gate on the default path: an over-budget FRONTIER choice falls to
  // the first sovereign tier (the product's whole promise); with no sovereign
  // tier configured the budget still binds — the request fails loudly.
  if (provider.kind === 'FRONTIER') {
    const budget = await hostedGate(ctx, provider);
    if (!budget.allowed) {
      const sovereign = providers.find((p) => p.configured && p.kind !== 'FRONTIER');
      if (!sovereign) {
        throw new Error(`gateway: ${budget.reason} and no sovereign tier is configured`);
      }
      return {
        kind: sovereign.kind,
        model: sovereign.model,
        decision: {
          ...baseDecision,
          source: 'fallback',
          reason: `${baseDecision.reason}; ${budget.reason} → fell back to ${sovereign.kind}`,
          candidatesTried: ['FRONTIER:budget-exceeded'],
          fallback: { from: 'FRONTIER', to: sovereign.kind, reason: 'budget-exceeded' },
        },
      };
    }
  }

  // A person marked another connection of this tier as a backup: ask first whether the choice answers.
  if (candidates.length > 1) {
    const tried: string[] = [];
    for (const c of candidates) {
      const health = await probeProviderCached(c.kind, c.env);
      if (!isUsable(health)) { tried.push(`${c.name}:${health.status}`); continue; }
      if (c === provider) return { ...resolved(c), decision: baseDecision };
      if (!(await hostedGate(ctx, c)).allowed) { tried.push(`${c.name}:budget-exceeded`); continue; }
      return {
        ...resolved(c),
        decision: {
          ...baseDecision, source: 'fallback', reason: `${baseDecision.reason}; it did not answer → used the backup ${c.name}`,
          candidatesTried: tried, fallback: { from: provider.name, to: c.name, reason: tried[0]?.split(':').pop() ?? 'unreachable' },
        },
      };
    }
  }

  // Opt-in health fallback (pre-PR6 LUMEY_MODEL_FALLBACK) — same walk as
  // before, but the fallback edge is now RECORDED in the decision trail.
  if (env.LUMEY_MODEL_FALLBACK === 'true') {
    const configured = providers.filter((p) => p.configured);
    const ordered: Candidate[] = [provider, ...configured.filter((p) => p.kind !== provider.kind).map((p) => ({ kind: p.kind, model: p.model, name: p.kind, env }))];
    const tried: string[] = [];
    for (const candidate of ordered) {
      // The budget binds on EVERY path to the paid tier — including this
      // health-fallback walk (H1: previously it could fall onto an exhausted
      // frontier ceiling when the sovereign tier was down).
      if (candidate.kind === 'FRONTIER') {
        const budget = await hostedGate(ctx, candidate);
        if (!budget.allowed) {
          tried.push('FRONTIER:budget-exceeded');
          continue;
        }
      }
      const health = await probeProviderCached(candidate.kind, candidate.env);
      if (isUsable(health)) {
        if (candidate === provider) return { ...resolved(provider), decision: baseDecision };
        return {
          kind: candidate.kind,
          model: candidate.model,
          decision: {
            ...baseDecision,
            source: 'fallback',
            reason: `${baseDecision.reason}; ${provider.kind} ${tried[tried.length - 1]?.split(':')[1] ?? 'unreachable'} → fell back to ${candidate.kind}`,
            candidatesTried: tried,
            fallback: { from: provider.kind, to: candidate.kind, reason: tried[0]?.split(':')[1] ?? 'unreachable' },
          },
        };
      }
      tried.push(`${candidate.kind}:${health.status}`);
    }
    // Nothing reachable — the primary, so the run fails with a clear model error.
    return {
      ...resolved(provider),
      decision: { ...baseDecision, reason: `${baseDecision.reason}; no tier reachable — using ${provider.kind} anyway`, candidatesTried: tried },
    };
  }

  return { ...resolved(provider), decision: baseDecision };
}

/**
 * Assemble the full route context for a run: the task's routable facts
 * (type, priority, labels, project) + the run's organization. One read each,
 * at run start only. Falls back to bare facts if a read fails — routing must
 * never block a run.
 */
export async function routeContextForRun(base: {
  runId: string;
  taskId: string;
  agentId: string;
  projectId?: string | null;
  preferredModel?: string | null;
  preferredTier?: ModelProviderKind | null;
}): Promise<RouteRequestContext> {
  let organizationId = '';
  let taskType: string | null = null;
  let priority: string | null = null;
  let labels: string[] = [];
  let requestedById: string | null = null;
  let teamId: string | null = null;
  try {
    const [run, task] = await Promise.all([
      prisma.agentRun.findUnique({ where: { id: base.runId }, select: { organizationId: true, requestedById: true, missionStep: { select: { mission: { select: { teamId: true } } } } } }),
      prisma.task.findUnique({ where: { id: base.taskId }, select: { taskType: true, priority: true, labels: true, projectId: true } }),
    ]);
    organizationId = run?.organizationId ?? '';
    requestedById = run?.requestedById ?? null;
    teamId = run?.missionStep?.mission.teamId ?? null;
    taskType = task?.taskType ?? null;
    priority = task?.priority ?? null;
    labels = task?.labels ?? [];
    if (!base.projectId && task?.projectId) base = { ...base, projectId: task.projectId };
  } catch (err) {
    logger.warn({ err, runId: base.runId }, '[gateway] route-context read failed — routing with bare facts');
  }
  return {
    organizationId,
    runId: base.runId,
    agentId: base.agentId,
    projectId: base.projectId ?? null,
    taskType,
    priority,
    labels,
    preferredModel: base.preferredModel ?? null,
    preferredTier: base.preferredTier ?? null,
    requestedById,
    teamId,
  };
}

export interface RouteRuleNotice {
  readonly name: string;
  /** The model the rule sends work to first. */
  readonly tier: ModelProviderKind;
  readonly model: string | null;
  /** Null when it holds for all of this work; otherwise for which part of it. */
  readonly onlyFor: string | null;
}

const RULE_WORDS: Record<keyof MatchRules, (v: string) => string> = {
  taskType: (v) => `${v.toLowerCase()} cards`,
  priority: (v) => `${v} cards`,
  projectId: () => 'one project',
  agentId: () => 'one agent',
  labels: (v) => `cards labelled ${v}`,
};

/**
 * Gateway rules that decide the model before anyone's own choice does. A person who picks a model
 * is told, instead of finding out from the run. What is not known yet (the card, say) makes a rule
 * a "may", not a "will". Uses the same order as {@link resolveRoute}: the first rule that fits wins.
 */
export async function rulesOverChoice(
  organizationId: string,
  known: { projectId?: string; agentIds?: readonly string[]; task?: { taskType: string; priority: string; labels: readonly string[] } | null },
  env: NodeJS.ProcessEnv,
): Promise<RouteRuleNotice[]> {
  const policies = await prisma.modelRoutePolicy.findMany({ where: { organizationId, enabled: true }, orderBy: { createdAt: 'asc' } });
  const providers = listModelProviders(env);
  const extras = await extraConnections(organizationId, env);
  const out: RouteRuleNotice[] = [];
  for (const policy of policies) {
    const rules = (policy.matchRules ?? {}) as MatchRules;
    if (rules.projectId && known.projectId && rules.projectId !== known.projectId) continue;
    if (rules.agentId && known.agentIds?.length && !known.agentIds.includes(rules.agentId)) continue;
    if (known.task && !matchesRules({ taskType: rules.taskType, priority: rules.priority, labels: rules.labels }, { organizationId, ...known.task })) continue;
    const targets = (Array.isArray(policy.orderedTargets) ? policy.orderedTargets : []) as unknown as RouteTarget[];
    const target = targets.map((t) => connectionFor(t, providers, extras, env)).find((c) => c !== null);
    if (!target) continue; // nothing it names is connected, so the choice stands
    const open = (Object.keys(RULE_WORDS) as (keyof MatchRules)[]).filter((k) => {
      const v = rules[k];
      if (!v || (Array.isArray(v) && !v.length)) return false;
      if (k === 'projectId') return !known.projectId;
      if (k === 'agentId') return known.agentIds?.length !== 1;
      return !known.task;
    });
    out.push({
      name: policy.name, tier: target.kind, model: target.model,
      onlyFor: open.length ? open.map((k) => RULE_WORDS[k]([rules[k]].flat().join(' or '))).join(', ') : null,
    });
    if (!open.length) break; // nothing after a rule that always fits is ever reached
  }
  return out;
}

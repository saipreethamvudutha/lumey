/**
 * The two backends the build plan names — both are the same raw-HTTP
 * `HttpModelClient`, configured differently. They exist as named factories so
 * the difference (defaults + the safety check) is explicit at the call site,
 * and so a RoutingPolicy can later pick "local" vs "frontier" by intent.
 *
 *   - Local: a self-hosted, OpenAI-compatible server (vLLM / Ollama). No auth by
 *     default; defaults to Ollama's local endpoint. This is the air-gap / cost
 *     path.
 *   - Frontier: a hosted gateway over HTTPS. An API key is mandatory — we fail
 *     loudly rather than send an unauthenticated request that 401s mid-run.
 */
import { HttpModelClient, type HttpModelClientConfig, type ModelRouteContext } from './httpModelClient';
import type { ModelClient } from './types';
import { listModelProviders, selectProvider, type ModelProvider } from './modelProviders';
import { endpointFor, probeProviderCached } from './modelHealth';
import { describeModelRuntime, type ModelRuntime } from './modelRuntime';
import { resolveRoute, type RouteRequestContext } from './routingPolicy';
import { limitModelClient } from './limitedClient';
import { estimateCostUsdMicros } from './modelPricing';
import { governModelClient } from './providerGovernor';
import { envWithOrgProviders } from '../../../../services/modelProviderConfig.service';
import { logger } from '../../../../lib/logger';
import { withSpan } from '../../../../observability/tracing';
import { recordRouteDecision } from '../../../../observability/metrics';

const DEFAULT_LOCAL_BASE_URL = 'http://localhost:11434/v1'; // Ollama's OpenAI-compatible endpoint

export interface LocalModelConfig extends Omit<HttpModelClientConfig, 'baseUrl'> {
  /** Defaults to Ollama's local endpoint when omitted. */
  baseUrl?: string;
}

/** A client for a self-hosted, OpenAI-compatible model server (vLLM / Ollama). */
export function createLocalModelClient(config: LocalModelConfig): ModelClient {
  return new HttpModelClient({ providerKind: 'LOCAL', ...config, baseUrl: config.baseUrl ?? DEFAULT_LOCAL_BASE_URL });
}

export interface FrontierModelConfig extends HttpModelClientConfig {
  /** Mandatory for a frontier gateway. */
  apiKey: string;
}

/** A client for a hosted frontier gateway over HTTPS. Requires an API key. */
export function createFrontierModelClient(config: FrontierModelConfig): ModelClient {
  if (!config.apiKey) {
    throw new Error('createFrontierModelClient: apiKey is required for a frontier backend');
  }
  return new HttpModelClient({ providerKind: 'FRONTIER', ...config });
}

/**
 * Resolve a ModelClient from environment — the native runtime's default model
 * source. Throws (loudly, not at request time) when nothing is configured, so a
 * deployment without a model fails a `native` run with a clear message instead
 * of silently misbehaving.
 *
 *   LUMEY_MODEL_BACKEND = local | frontier            (default: local)
 *   local:    LUMEY_LOCAL_MODEL (req), LUMEY_LOCAL_MODEL_URL (opt)
 *   frontier: LUMEY_FRONTIER_URL, LUMEY_FRONTIER_MODEL, LUMEY_FRONTIER_API_KEY (all req)
 */
function timeoutFromEnv(env: NodeJS.ProcessEnv, fallbackMs: number): number {
  const v = Number(env.LUMEY_MODEL_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : fallbackMs;
}

/**
 * `LUMEY_PROMPT_CACHE` = `anthropic` to emit an explicit `cache_control`
 * breakpoint; anything else (including unset) leaves the body untouched.
 *
 * Fails closed on an unrecognised value rather than guessing a dialect: sending
 * the wrong provider's cache field is how a cost optimisation becomes a 400 on
 * every request. Unset is the correct default for providers that cache a
 * repeated prefix automatically — there, caching is already working and needs
 * no field.
 */
function promptCacheFromEnv(env: NodeJS.ProcessEnv): 'off' | 'anthropic' {
  return env.LUMEY_PROMPT_CACHE?.trim().toLowerCase() === 'anthropic' ? 'anthropic' : 'off';
}

/**
 * Build the concrete client for a tier + model (reads the tier's secrets from
 * env). `routeContext`, when present, turns on the gateway flight recorder for
 * every completion the client makes (PR6).
 */
export function buildClientForTarget(
  kind: ModelProvider['kind'],
  model: string | null,
  env: NodeJS.ProcessEnv,
  routeContext?: ModelRouteContext,
  runtime?: ModelRuntime,
): ModelClient {
  if (!model) throw new Error(`native runtime: provider ${kind} has no model configured`);
  // Every client is wrapped by the provider governor (capacity + backpressure +
  // circuit breaker). Transparent unless a cap/breaker is configured for the
  // kind, so behavior is unchanged by default. See providerGovernor.ts.
  const governed = runtime?.wire === 'ollama' ? withOllamaQueue(kind, env) : env;
  const govern = (client: ModelClient) => {
    const inner = governModelClient(client, kind, governed);
    // The limits come first, so a request that waits for its minute holds nobody else's place.
    return routeContext ? limitModelClient(inner, routeContext, { hosted: kind === 'FRONTIER', priced: estimateCostUsdMicros(kind, model, 1, 1, 0, env) !== null }) : inner;
  };
  const server = { wire: runtime?.wire, limits: runtime?.limits, pricing: env.LUMEY_MODEL_PRICING };
  switch (kind) {
    case 'FRONTIER': {
      const baseUrl = env.LUMEY_FRONTIER_URL;
      const apiKey = env.LUMEY_FRONTIER_API_KEY;
      if (!baseUrl || !apiKey) throw new Error('native runtime: frontier model not fully configured (LUMEY_FRONTIER_URL, LUMEY_FRONTIER_API_KEY)');
      // Frontier APIs are fast but a cold/long generation still warrants headroom.
      return govern(
        new HttpModelClient({
          providerKind: 'FRONTIER',
          baseUrl,
          model,
          apiKey,
          timeoutMs: timeoutFromEnv(env, 120_000),
          promptCache: promptCacheFromEnv(env),
          routeContext,
          ...server,
        }),
      );
    }
    case 'SELF_HOSTED': {
      const baseUrl = env.LUMEY_SELFHOSTED_URL;
      if (!baseUrl) throw new Error('native runtime: self-hosted model not configured (LUMEY_SELFHOSTED_URL)');
      // OpenAI-compatible; optional bearer key. Self-hosted GPUs are quicker than
      // a laptop but slower than frontier — a middle-ground deadline.
      return govern(new HttpModelClient({ providerKind: 'SELF_HOSTED', baseUrl, model, apiKey: env.LUMEY_SELFHOSTED_API_KEY, timeoutMs: timeoutFromEnv(env, 200_000), routeContext, ...server }));
    }
    default: {
      // Local models on consumer hardware are slow — a cold load alone can take
      // ~30s, and an agentic generation longer — so default to a generous deadline.
      return govern(new HttpModelClient({ providerKind: 'LOCAL', model, baseUrl: env.LUMEY_LOCAL_MODEL_URL ?? DEFAULT_LOCAL_BASE_URL, timeoutMs: timeoutFromEnv(env, 300_000), routeContext, ...server }));
    }
  }
}

/**
 * Ollama answers `OLLAMA_NUM_PARALLEL` requests at a time (one, unless set) and holds
 * the rest without a word. Queue here instead, so several agents sharing one graphics
 * card wait their turn without using up their time limits. A configured cap wins.
 */
function withOllamaQueue(kind: ModelProvider['kind'], env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const key = `LUMEY_${kind === 'SELF_HOSTED' ? 'SELFHOSTED' : kind}_MAX_CONCURRENT`;
  if (env[key] || env.LUMEY_PROVIDER_MAX_CONCURRENT) return env;
  return { ...env, [key]: env.OLLAMA_NUM_PARALLEL || '1' };
}

/**
 * {@link buildClientForTarget}, after asking the server what it is and how much it can
 * hold. Runs use this one: without it a prompt can be too long for the model and be cut.
 */
export async function connectModel(
  kind: ModelProvider['kind'],
  model: string | null,
  env: NodeJS.ProcessEnv = process.env,
  routeContext?: ModelRouteContext,
): Promise<ModelClient> {
  const { baseUrl = kind === 'LOCAL' ? DEFAULT_LOCAL_BASE_URL : undefined, apiKey } = endpointFor(kind, env);
  const runtime = model && baseUrl ? await describeModelRuntime({ kind, baseUrl, model, apiKey, env }) : undefined;
  return buildClientForTarget(kind, model, env, routeContext, runtime);
}

/** Build the concrete client for a chosen provider (reads its secrets from env). */
function buildClientForProvider(provider: ModelProvider, env: NodeJS.ProcessEnv): ModelClient {
  return buildClientForTarget(provider.kind, provider.model, env);
}

/**
 * Resolve a ModelClient for a run via the provider router: an agent's preferred
 * model (from policy) wins if its tier is configured, else the default tier, else
 * the first configured one (local → self-hosted → frontier). Throws loudly (not
 * at request time) when nothing is configured.
 */
export function modelClientForContext(
  ctx: { preferredModel?: string | null } = {},
  env: NodeJS.ProcessEnv = process.env,
): ModelClient {
  const provider = selectProvider(listModelProviders(env), ctx.preferredModel);
  if (!provider) {
    throw new Error('native runtime: no model provider configured (set LUMEY_LOCAL_MODEL, LUMEY_SELFHOSTED_*, or LUMEY_FRONTIER_*)');
  }
  return buildClientForProvider(provider, env);
}

/** Back-compat entry point: route with no per-agent preference. */
export function modelClientFromEnv(env: NodeJS.ProcessEnv = process.env): ModelClient {
  return modelClientForContext({}, env);
}

/** A probed tier is *usable* if its endpoint answered at all — a wrong key
 *  (auth_failed) or no response (unreachable) means fall through to the next. */
function isUsable(health: { status: string }): boolean {
  return health.status === 'healthy' || health.status === 'reachable';
}

/** Fallback is opt-in: enabling it may route a run to a configured frontier tier
 *  when the sovereign tiers are down — a cost/data-boundary choice a deployment
 *  makes deliberately. Off unless `LUMEY_MODEL_FALLBACK=true`. */
function fallbackEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.LUMEY_MODEL_FALLBACK === 'true';
}

/**
 * Resolve a ModelClient like {@link modelClientForContext}, but — when
 * `LUMEY_MODEL_FALLBACK=true` — **health-probe the choice and fall through** the
 * remaining configured tiers (in the sovereign-first priority order) if it can't
 * be reached. This keeps a run from failing at its first model call just because
 * the preferred/default endpoint is down. Probes are cached (short TTL), so a
 * burst of runs doesn't storm the endpoints. If nothing is reachable we still
 * return the primary choice, so the run proceeds and fails with a clear model
 * error rather than a silent stall.
 */
export async function modelClientForContextWithFallback(
  ctx: { preferredModel?: string | null } = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<ModelClient> {
  const providers = listModelProviders(env).filter((p) => p.configured);
  const primary = selectProvider(listModelProviders(env), ctx.preferredModel);
  if (!primary) {
    throw new Error('native runtime: no model provider configured (set LUMEY_LOCAL_MODEL, LUMEY_SELFHOSTED_*, or LUMEY_FRONTIER_*)');
  }
  if (!fallbackEnabled(env)) return connectModel(primary.kind, primary.model, env);

  // Candidates: the primary first, then every other configured tier in priority
  // order (`providers` is already sovereign-first).
  const ordered = [primary, ...providers.filter((p) => p.kind !== primary.kind)];
  let primaryStatus = 'unknown';
  for (const provider of ordered) {
    const health = await probeProviderCached(provider.kind, env);
    if (provider.kind === primary.kind) primaryStatus = health.status; // primary is always first
    if (isUsable(health)) {
      if (provider.kind !== primary.kind) {
        logger.warn({ from: primary.kind, to: provider.kind, primaryStatus }, '[model-router] primary tier unreachable — fell back');
      }
      return connectModel(provider.kind, provider.model, env);
    }
  }
  // Nothing reachable — use the primary so the run surfaces a clear model error.
  logger.warn({ primary: primary.kind }, '[model-router] no tier reachable — using the primary anyway');
  return connectModel(primary.kind, primary.model, env);
}

/**
 * Gateway 2.0 entry point (PR6): resolve the route through the org's
 * ModelRoutePolicy rules (falling back to the pre-PR6 selection when none
 * match), then build the client with the flight-recorder context attached —
 * every completion this client makes lands in ModelRequestLog with the
 * explainable decision that sent it there.
 */
export async function routedModelClientForRun(
  ctx: RouteRequestContext,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ModelClient> {
  // Per-org provider connections (DB, encrypted keys) overlay the deployment
  // env — routing, budgets, and the flight recorder all read the merged view.
  const effectiveEnv = await envWithOrgProviders(ctx.organizationId, env);
  // Observability: gateway.route is the span that explains WHERE a run's
  // inference went — decision source/target as attributes, ids on the span
  // (never on metric labels). The counter is the alertable aggregate.
  const route = await withSpan(
    'gateway.route',
    { 'lumey.run_id': ctx.runId ?? '', 'lumey.org_id': ctx.organizationId },
    () => resolveRoute(ctx, effectiveEnv),
  );
  recordRouteDecision(
    route.decision.source,
    route.decision.fallback ? route.decision.fallback.reason.split(':')[0] : null,
  );
  // No org (context read failed) → no flight recorder; never write bogus rows.
  const routeContext = ctx.organizationId
    ? { ...servedFor(ctx), connection: route.connection?.label ?? null, decision: route.decision }
    : undefined;
  return connectModel(route.kind, route.model, route.connection?.env ?? effectiveEnv, routeContext);
}

/** Who a request is for, as limits and the request log name them. */
export const servedFor = (ctx: RouteRequestContext): Omit<ModelRouteContext, 'decision'> => ({
  organizationId: ctx.organizationId, runId: ctx.runId, agentId: ctx.agentId, projectId: ctx.projectId, teamId: ctx.teamId, requestedById: ctx.requestedById,
});

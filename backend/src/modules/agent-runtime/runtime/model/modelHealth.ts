/**
 * Model connectivity probe — "is this tier actually reachable?" before you commit
 * a real run to it. It does the cheapest possible request against the configured
 * endpoint (a GET on the OpenAI-compatible `/models` list — no tokens generated,
 * no cost) and classifies the outcome. This is what you click right after pasting
 * a new endpoint + key (e.g. GLM via z.ai): it tells you *reachable / auth-failed
 * / unreachable* in one round-trip, and is the seam a health-probed router
 * fallback will reuse.
 *
 * No SSRF surface: it only ever probes the deployment's own server-configured
 * providers, addressed by tier id — never a URL supplied by the caller.
 */
import { createHash } from 'crypto';
import type { ModelProviderKind } from './modelProviders';

export interface ProviderHealth {
  /** healthy = 2xx · reachable = a non-2xx HTTP response · auth_failed = 401/403 · unreachable = no response. */
  readonly status: 'healthy' | 'reachable' | 'auth_failed' | 'unreachable';
  readonly httpStatus?: number;
  readonly latencyMs?: number;
  readonly detail?: string;
}

const DEFAULT_LOCAL_BASE_URL = 'http://localhost:11434/v1';

/** The real (credentialed) endpoint for a tier, read from env. */
export function endpointFor(kind: ModelProviderKind, env: NodeJS.ProcessEnv): { baseUrl?: string; apiKey?: string } {
  switch (kind) {
    case 'FRONTIER':
      return { baseUrl: env.LUMEY_FRONTIER_URL, apiKey: env.LUMEY_FRONTIER_API_KEY };
    case 'SELF_HOSTED':
      return { baseUrl: env.LUMEY_SELFHOSTED_URL, apiKey: env.LUMEY_SELFHOSTED_API_KEY };
    default:
      return { baseUrl: env.LUMEY_LOCAL_MODEL_URL ?? (env.LUMEY_LOCAL_MODEL ? DEFAULT_LOCAL_BASE_URL : undefined) };
  }
}

/**
 * Probe a tier's endpoint (GET `<baseUrl>/models`) with a short timeout.
 * `fetchImpl` is injectable for tests; production uses global `fetch`.
 */
export async function probeProvider(
  kind: ModelProviderKind,
  env: NodeJS.ProcessEnv = process.env,
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<ProviderHealth> {
  const { baseUrl, apiKey } = endpointFor(kind, env);
  if (!baseUrl) return { status: 'unreachable', detail: 'not configured' };

  const doFetch = opts.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 8000);
  const start = Date.now();
  try {
    // Send BOTH auth styles: OpenAI-compatible servers (vLLM/Ollama/OpenAI)
    // read `Authorization: Bearer`, while Anthropic's own `/v1/models` requires
    // `x-api-key` + `anthropic-version` and 401s on Bearer. Sending both is
    // harmless (each server ignores the header it doesn't use) and makes the
    // probe honest for an Anthropic frontier endpoint whose completions work.
    const headers: Record<string, string> = {};
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
      headers['x-api-key'] = apiKey;
      headers['anthropic-version'] = '2023-06-01';
    }
    const res = await doFetch(`${baseUrl.replace(/\/$/, '')}/models`, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    const latencyMs = Date.now() - start;
    if (res.ok) return { status: 'healthy', httpStatus: res.status, latencyMs };
    if (res.status === 401 || res.status === 403) return { status: 'auth_failed', httpStatus: res.status, latencyMs };
    return { status: 'reachable', httpStatus: res.status, latencyMs, detail: `HTTP ${res.status}` };
  } catch (err) {
    const detail = err instanceof Error ? (err.name === 'AbortError' ? 'timeout' : err.message) : 'network error';
    return { status: 'unreachable', detail };
  } finally {
    clearTimeout(timer);
  }
}

// ── Short-TTL health cache ────────────────────────────────────────────────────
//
// The router's fallback consults health *per run*; without a cache, a burst of
// runs would each probe every candidate tier — a probe storm against the model
// endpoints. So results are memoized per tier for a short window: the first run in
// a window probes, the rest reuse it. The TTL is short enough that a tier coming
// back up (or going down) is noticed within seconds.

const DEFAULT_HEALTH_TTL_MS = 30_000;

interface CacheEntry {
  readonly health: ProviderHealth;
  readonly expiresAt: number;
}
/** Per connection, not per tier: two organizations may point one tier at different servers. */
const healthCache = new Map<string, CacheEntry & { kind: ModelProviderKind }>();

/**
 * {@link probeProvider}, memoized per tier for `ttlMs` (default 30s). A fresh
 * probe runs only on a cache miss or after expiry; concurrent callers within the
 * window share one result. `now`/`fetchImpl` are injectable for tests.
 */
export async function probeProviderCached(
  kind: ModelProviderKind,
  env: NodeJS.ProcessEnv = process.env,
  opts: { ttlMs?: number; timeoutMs?: number; fetchImpl?: typeof fetch; now?: number } = {},
): Promise<ProviderHealth> {
  const now = opts.now ?? Date.now();
  const { baseUrl, apiKey } = endpointFor(kind, env);
  const key = `${kind}|${baseUrl ?? ''}|${apiKey ? createHash('sha256').update(apiKey).digest('hex') : ''}`;
  const cached = healthCache.get(key);
  if (cached && cached.expiresAt > now) return cached.health;

  const health = await probeProvider(kind, env, { timeoutMs: opts.timeoutMs, fetchImpl: opts.fetchImpl });
  healthCache.set(key, { kind, health, expiresAt: now + (opts.ttlMs ?? DEFAULT_HEALTH_TTL_MS) });
  return health;
}

/** Drop cached health (a tier's config changed, or a test needs a clean slate). */
export function resetHealthCache(kind?: ModelProviderKind): void {
  for (const [key, entry] of healthCache) if (!kind || entry.kind === kind) healthCache.delete(key);
}

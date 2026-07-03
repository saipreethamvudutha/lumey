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
function endpointFor(kind: ModelProviderKind, env: NodeJS.ProcessEnv): { baseUrl?: string; apiKey?: string } {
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
    const res = await doFetch(`${baseUrl.replace(/\/$/, '')}/models`, {
      method: 'GET',
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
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

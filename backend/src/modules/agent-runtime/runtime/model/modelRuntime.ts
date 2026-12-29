/**
 * What a model server can really do, asked of the server itself.
 *
 * The prompt budget used to be a guess (24,000 tokens). Ollama gives a model only
 * 4,096 tokens on a graphics card under 24 GB unless told otherwise, and through its
 * OpenAI-compatible route it drops the start of a longer prompt without an error:
 * the system prompt and the task go first. So for each connection this module finds
 *
 *   - which API to speak: Ollama's own (it can set the window, refuse a prompt that
 *     does not fit, and report reused tokens) or the OpenAI-compatible one;
 *   - how large the window is, and how much of it a prompt may use.
 *
 * Every lookup is best effort and cached. A server that says nothing leaves
 * `limits` null and the caller keeps its own default.
 */
import type { ModelProviderKind } from './modelProviders';
import type { ModelLimits } from './types';

export type ModelWire = 'openai' | 'ollama';

export interface ModelRuntime {
  readonly wire: ModelWire;
  readonly limits: ModelLimits | null;
  /** False when the server says the model cannot call tools. Null = it did not say. */
  readonly supportsTools: boolean | null;
  /** False when the server says it does not have the model. Null = it did not say. */
  readonly installed: boolean | null;
}

/** Window asked of Ollama when nobody configured one. Large enough for agent work, small enough for a laptop. */
export const DEFAULT_OLLAMA_WINDOW = 32_768;
/** Most of a very large window one prompt may use: cost and speed get worse long before 1M tokens. */
const MAX_DEFAULT_PROMPT = 128_000;
const MAX_REPLY = 8_192;
/** Ollama's own default of 0.8 suits stories. Code and tool calls need less chance. */
const STEADY = 0.2;
const LOOKUP_TIMEOUT_MS = 3_000;
const FOUND_TTL_MS = 5 * 60_000;
const NOT_FOUND_TTL_MS = 15_000;

const UNKNOWN: ModelRuntime = { wire: 'openai', limits: null, supportsTools: null, installed: null };

/** Ollama's own API sits beside its `/v1` route. */
export function ollamaRoot(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
}

/** `LUMEY_MODEL_CONTEXT_TOKENS`: the prompt budget an operator set by hand. */
export function configuredPromptTokens(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const v = Number(env.LUMEY_MODEL_CONTEXT_TOKENS);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
}

/** Split a window into prompt and reply. An operator's budget wins, but never past what fits. */
export function limitsForWindow(contextWindow: number, configured?: number): ModelLimits {
  const replyTokens = Math.min(MAX_REPLY, Math.floor(contextWindow / 4));
  const fits = contextWindow - replyTokens;
  return { contextWindow, replyTokens, promptTokens: Math.min(fits, configured ?? MAX_DEFAULT_PROMPT) };
}

interface Lookup {
  readonly kind: ModelProviderKind;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}

async function json(q: Lookup, url: string, body?: unknown): Promise<{ status: number; data: Record<string, unknown> } | null> {
  try {
    const res = await (q.fetchImpl ?? fetch)(url, {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(q.apiKey ? { authorization: `Bearer ${q.apiKey}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return { status: res.status, data: data && typeof data === 'object' ? data : {} };
  } catch {
    return null;
  }
}

const positive = (v: unknown): number | undefined => (typeof v === 'number' && v > 0 ? v : undefined);

async function ollamaRuntime(q: Lookup): Promise<ModelRuntime | null> {
  const root = ollamaRoot(q.baseUrl);
  const version = await json(q, `${root}/api/version`);
  if (version?.status !== 200 || typeof version.data.version !== 'string') return null;

  const configured = configuredPromptTokens(q.env);
  const show = await json(q, `${root}/api/show`, { model: q.model });
  const info = (show?.data.model_info ?? {}) as Record<string, unknown>;
  const modelMax = positive(Object.entries(info).find(([k]) => k.endsWith('.context_length'))?.[1]);
  // A window written into the model's own Modelfile is a deliberate choice; keep it.
  const params = typeof show?.data.parameters === 'string' ? show.data.parameters : '';
  const fromModelfile = positive(Number(/^num_ctx\s+(\d+)/m.exec(params)?.[1]));
  // The operator sets the prompt budget; a third more leaves the reply its quarter of the window.
  const wanted = configured ? Math.max(Math.ceil((configured * 4) / 3), 2_048) : (fromModelfile ?? DEFAULT_OLLAMA_WINDOW);
  const window = Math.min(wanted, modelMax ?? wanted);
  const capabilities = Array.isArray(show?.data.capabilities) ? (show.data.capabilities as unknown[]) : null;
  return {
    wire: 'ollama',
    limits: { ...limitsForWindow(window, configured), ...(modelMax ? { modelMax } : {}), ...(/^temperature\s/m.test(params) ? {} : { temperature: STEADY }) },
    supportsTools: capabilities ? capabilities.includes('tools') : null,
    installed: show ? show.status !== 404 : null,
  };
}

/** vLLM, llama.cpp, LM Studio and hosted gateways all describe the window a little differently. */
async function openAiRuntime(q: Lookup): Promise<ModelRuntime> {
  const configured = configuredPromptTokens(q.env);
  const base = q.baseUrl.replace(/\/+$/, '');
  const list = await json(q, `${base}/models`);
  const rows = Array.isArray(list?.data.data) ? (list.data.data as Record<string, unknown>[]) : [];
  const row = rows.find((r) => r.id === q.model);
  let window = positive(row?.max_model_len) ?? positive(row?.context_length) ?? positive(row?.context_window);
  if (!window && q.kind !== 'FRONTIER') {
    const props = await json(q, `${ollamaRoot(base)}/props`); // llama.cpp: the window of one slot
    window = positive((props?.data.default_generation_settings as Record<string, unknown> | undefined)?.n_ctx);
  }
  const listed = row?.supported_parameters;
  return {
    wire: 'openai',
    limits: window ? limitsForWindow(window, configured) : null,
    supportsTools: Array.isArray(listed) ? listed.includes('tools') : null,
    installed: rows.length ? Boolean(row) : null,
  };
}

const cache = new Map<string, { at: number; found: boolean; value: Promise<ModelRuntime> }>();

/** Describe the server behind one connection. Never throws. */
export async function describeModelRuntime(q: Lookup): Promise<ModelRuntime> {
  const key = [q.kind, q.baseUrl, q.model, configuredPromptTokens(q.env) ?? ''].join('|');
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < (hit.found ? FOUND_TTL_MS : NOT_FOUND_TTL_MS)) return hit.value;
  const entry = { at: Date.now(), found: true, value: Promise.resolve(UNKNOWN) };
  entry.value = (async () => {
    const own = q.kind === 'FRONTIER' ? null : await ollamaRuntime(q);
    const runtime = own ?? (await openAiRuntime(q));
    entry.found = runtime.limits !== null && runtime.installed !== false;
    return runtime;
  })().catch(() => {
    entry.found = false;
    return UNKNOWN;
  });
  cache.set(key, entry);
  return entry.value;
}

/** Forget what was learned (a connection changed, or a test needs a clean slate). */
export function resetModelRuntimeCache(): void {
  cache.clear();
}

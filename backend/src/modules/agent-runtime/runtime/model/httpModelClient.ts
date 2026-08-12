/**
 * HttpModelClient — a model-agnostic inference client over **raw HTTP**, no
 * vendor SDK. It speaks the OpenAI-compatible `/chat/completions` wire format,
 * which is the de-facto standard exposed by local servers (vLLM, Ollama,
 * llama.cpp) and frontier gateways alike. Point it at a `baseUrl` + `model` and
 * it works; swapping models is config, never code.
 *
 * What it owns: request/response mapping to our runtime-neutral types, a
 * deadline (timeout), bounded exponential-backoff retries on *retryable*
 * failures only, honest error classification, and SSE streaming.
 *
 * What it deliberately does NOT own: arg parsing/validation (ToolRunner, M2.5),
 * prompt assembly/caching (ContextEngine, M2.6), and routing between backends
 * (RoutingPolicy, later). This stays a thin, testable transport.
 */
import { recordModelRequest, recordBudgetBlock } from '../../../../observability/metrics';
import { withSpan } from '../../../../observability/tracing';
import { logModelRequest, type RouteDecisionRecord } from '../../../../services/gatewayAudit.service';
import { checkFrontierBudget, type BudgetStatus } from '../../../../services/gatewayBudget.service';
import { estimateCostUsdMicros } from './modelPricing';
import {
  ModelAuthError,
  ModelProtocolError,
  ModelRateLimitError,
  parseRetryAfterMs,
  ModelRequestError,
  ModelTimeoutError,
  ModelTransportError,
  ModelUnavailableError,
  ModelBudgetError,
} from './errors';
import type {
  ChatMessage,
  CompletionRequest,
  FinishReason,
  ModelClient,
  ModelResponse,
  ModelStreamChunk,
  ModelToolCall,
  ModelToolCallDelta,
  TokenUsage,
} from './types';

export interface HttpModelClientConfig {
  /** Base URL of an OpenAI-compatible server, e.g. `http://localhost:11434/v1`. */
  baseUrl: string;
  /** Model id to request, e.g. `llama3.1` or `gpt-4o-mini`. */
  model: string;
  /** Bearer token. Omitted for most local servers; required by frontier gateways. */
  apiKey?: string;
  /** Per-request deadline in ms. Default 60_000. */
  timeoutMs?: number;
  /** Retry attempts on retryable failures (total tries = maxRetries + 1). Default 2. */
  maxRetries?: number;
  /** Base back-off in ms; doubles each attempt. Default 250. */
  retryBaseMs?: number;
  /** Extra headers (e.g. a gateway org id). */
  headers?: Record<string, string>;
  /** Injectable fetch (tests / custom transport). Defaults to global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Injectable sleep (deterministic retry tests). Defaults to a real timer. */
  sleepImpl?: (ms: number) => Promise<void>;
  /**
   * Which routing tier this client serves (LOCAL | SELF_HOSTED | FRONTIER) —
   * observability label only (PR3); no behavioral effect.
   */
  providerKind?: string;
  /**
   * Prompt-cache dialect (Phase 1). Default `'off'` — and "off" does NOT mean
   * "uncached".
   *
   * Caching on this wire has two mechanisms, and only one needs a field:
   *   - **Automatic** (OpenAI, Groq, Gemini implicit): the provider caches a
   *     repeated prefix on its own. Nothing is sent; the win comes entirely
   *     from `ContextEngine`'s byte-identical prefix. This is the default path
   *     and it is already active.
   *   - **Explicit** (`'anthropic'`): the provider caches only what a
   *     `cache_control` block marks. Opt-in per deployment because it is a
   *     dialect field on an OpenAI-shaped body — a provider that validates
   *     unknown properties strictly rejects the whole request, turning a cost
   *     optimisation into a total outage.
   */
  promptCache?: 'off' | 'anthropic';
  /**
   * Gateway flight-recorder context (PR6). When present, every completion is
   * logged to ModelRequestLog with the route decision that built this client.
   * Absent for probes/embeddings/tests — those never touch the database.
   */
  routeContext?: ModelRouteContext;
}

/** Who this client is serving + why routing chose this tier (PR6). */
export interface ModelRouteContext {
  organizationId: string;
  runId?: string | null;
  /** Enables the per-agent ceiling on mid-run budget checks. */
  agentId?: string | null;
  decision: RouteDecisionRecord;
}

const DEFAULTS = { timeoutMs: 60_000, maxRetries: 2, retryBaseMs: 250 } as const;
/**
 * Ceiling on a provider-stated retry wait. Long enough for a per-minute token
 * bucket to refill (the case that motivated honouring the header at all),
 * short enough that a provider asking for an hour fails the turn instead of
 * silently parking a run.
 */
const MAX_RETRY_AFTER_MS = 90_000;

// Budget checks cost two queries — cache per (org, agent) for a minute so a
// chatty run pays one check per window, not per completion. Overshoot is
// bounded to one window's worth of requests. Exported for tests.
const BUDGET_CHECK_TTL_MS = 60_000;
const budgetCache = new Map<string, { at: number; status: BudgetStatus }>();

async function throttledBudgetCheck(organizationId: string, agentId: string | null): Promise<BudgetStatus> {
  const key = `${organizationId}:${agentId ?? ''}`;
  const hit = budgetCache.get(key);
  if (hit && Date.now() - hit.at < BUDGET_CHECK_TTL_MS) return hit.status;
  const status = await checkFrontierBudget(organizationId, agentId);
  budgetCache.set(key, { at: Date.now(), status });
  return status;
}

/** Test hook: clear the mid-run budget cache. */
export function clearBudgetCheckCache(): void {
  budgetCache.clear();
}

function mapFinishReason(raw: unknown): FinishReason {
  switch (raw) {
    case 'stop':
    case 'length':
    case 'content_filter':
      return raw;
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls';
    default:
      return 'unknown';
  }
}

/** Our neutral messages → OpenAI-compatible wire messages. */
function toWireMessages(messages: readonly ChatMessage[], cacheSystemPrefix = false): unknown[] {
  return messages.map((m, i) => {
    // One explicit cache breakpoint, on the system prompt — the only slice
    // guaranteed byte-identical across every turn of a run (ContextEngine
    // lever 1, proven by its prefix-stability test). Anthropic caches
    // everything up to and including a marked block, so marking message[0]
    // caches the persona, task, criteria, tool list, and operating rules.
    //
    // Only emitted when the deployment opts in, because this is a dialect
    // field on an OpenAI-shaped wire: providers that validate strictly reject
    // unknown properties outright (Groq already 400s on unknown *tool*
    // parameters), and a directive that kills every request is worse than no
    // caching. Providers with automatic prefix caching need no field at all —
    // stable leading bytes are the whole mechanism there.
    if (cacheSystemPrefix && i === 0 && m.role === 'system' && typeof m.content === 'string' && m.content.length > 0) {
      return { role: m.role, content: [{ type: 'text', text: m.content, cache_control: { type: 'ephemeral' } }] };
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: tc.arguments },
          // Echo provider data back verbatim — Gemini 3.x rejects the turn
          // without its thought_signature (see ModelToolCall.providerExtra).
          ...(tc.providerExtra !== undefined ? { extra_content: tc.providerExtra } : {}),
        })),
      };
    }
    if (m.role === 'tool') {
      return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    }
    return m.name ? { role: m.role, content: m.content, name: m.name } : { role: m.role, content: m.content };
  });
}

function buildBody(cfg: HttpModelClientConfig, req: CompletionRequest, stream: boolean): string {
  const body: Record<string, unknown> = {
    model: cfg.model,
    messages: toWireMessages(req.messages, cfg.promptCache === 'anthropic'),
    stream,
  };
  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    if (req.toolChoice) body.tool_choice = req.toolChoice;
  }
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
  if (req.stop?.length) body.stop = req.stop;
  if (stream) body.stream_options = { include_usage: true };
  return JSON.stringify(body);
}

function parseToolCalls(raw: unknown): ModelToolCall[] {
  if (!Array.isArray(raw)) return [];
  const calls: ModelToolCall[] = [];
  for (const tc of raw) {
    const fn = (tc as { function?: { name?: unknown; arguments?: unknown } }).function;
    if (!fn || typeof fn.name !== 'string') continue;
    const extra = (tc as { extra_content?: unknown }).extra_content;
    calls.push({
      id: String((tc as { id?: unknown }).id ?? `call_${calls.length}`),
      name: fn.name,
      arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
      // Round-trip provider data (e.g. Gemini's thought_signature) untouched.
      ...(extra !== undefined ? { providerExtra: extra } : {}),
    });
  }
  return calls;
}

/** A promise that rejects when the signal aborts (never resolves). */
function abortRejection(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const onAbort = () => reject(new Error('model request aborted'));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

function parseUsage(raw: unknown): TokenUsage {
  const u = (raw ?? {}) as Record<string, unknown>;
  const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
  // Cache detail is optional on this wire format. Distinguish "not reported"
  // from "reported zero": absent means we cannot say whether caching is
  // working, and reporting it as 0 would be a claim we have not earned.
  const details = u.prompt_tokens_details as Record<string, unknown> | undefined;
  const cached = details && typeof details.cached_tokens === 'number' ? details.cached_tokens : undefined;
  return {
    promptTokens: num(u.prompt_tokens),
    completionTokens: num(u.completion_tokens),
    totalTokens: num(u.total_tokens),
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
  };
}

export class HttpModelClient implements ModelClient {
  readonly model: string;
  private readonly cfg: Required<Pick<HttpModelClientConfig, 'timeoutMs' | 'maxRetries' | 'retryBaseMs'>> &
    HttpModelClientConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(config: HttpModelClientConfig) {
    if (!config.baseUrl) throw new Error('HttpModelClient: baseUrl is required');
    if (!config.model) throw new Error('HttpModelClient: model is required');
    this.cfg = { ...DEFAULTS, ...config };
    this.model = config.model;
    const f = config.fetchImpl ?? globalThis.fetch;
    if (!f) throw new Error('HttpModelClient: no fetch available; pass fetchImpl');
    this.fetchImpl = f;
    this.sleep = config.sleepImpl ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async complete(req: CompletionRequest): Promise<ModelResponse> {
    // Observability (PR3): every inference is a model.request span (ids/model
    // as attributes) + latency/token metrics labeled by provider kind only.
    const kind = this.cfg.providerKind ?? 'unknown';
    const startedAt = Date.now();
    // Mid-run budget gate: routing checks the ceiling at run START; a long
    // run makes many completions, so the paid tier re-checks (throttled)
    // before each one. Over budget → a typed, non-retryable error the loop
    // surfaces as a clean run failure with the reason.
    if (kind === 'FRONTIER' && this.cfg.routeContext) {
      const status = await throttledBudgetCheck(this.cfg.routeContext.organizationId, this.cfg.routeContext.agentId ?? null);
      if (!status.allowed) {
        recordBudgetBlock();
        throw new ModelBudgetError(status.reason ?? 'monthly ceiling reached');
      }
    }
    return withSpan('model.request', { 'lumey.provider_kind': kind, 'lumey.model': this.model }, async () => {
      try {
        const out = await this.completeInner(req);
        recordModelRequest({
          providerKind: kind,
          outcome: 'ok',
          durationSeconds: (Date.now() - startedAt) / 1000,
          inputTokens: out.usage.promptTokens,
          outputTokens: out.usage.completionTokens,
        });
        this.audit('ok', Date.now() - startedAt, out.usage.promptTokens, out.usage.completionTokens, out.usage.cachedInputTokens);
        return out;
      } catch (err) {
        recordModelRequest({ providerKind: kind, outcome: 'error', durationSeconds: (Date.now() - startedAt) / 1000 });
        this.audit('error', Date.now() - startedAt);
        throw err;
      }
    });
  }

  /** Gateway flight recorder (PR6): fire-and-forget, only when a run context
   *  was attached — probes/embeddings/tests never touch the database. */
  private audit(
    outcome: 'ok' | 'error',
    latencyMs: number,
    inputTokens?: number,
    outputTokens?: number,
    cachedInputTokens?: number,
  ): void {
    const ctx = this.cfg.routeContext;
    if (!ctx) return;
    logModelRequest({
      organizationId: ctx.organizationId,
      runId: ctx.runId,
      providerKind: this.cfg.providerKind ?? 'unknown',
      model: this.model,
      outcome,
      routeDecision: ctx.decision,
      latencyMs,
      inputTokens: inputTokens ?? null,
      outputTokens: outputTokens ?? null,
      cachedInputTokens: cachedInputTokens ?? null,
      estimatedCostUsdMicros:
        inputTokens != null && outputTokens != null
          ? estimateCostUsdMicros(this.cfg.providerKind ?? 'unknown', this.model, inputTokens, outputTokens, cachedInputTokens ?? 0)
          : null,
    });
  }

  private async completeInner(req: CompletionRequest): Promise<ModelResponse> {
    // The body read happens INSIDE the armed deadline/abort window (see
    // attempt): a server that sends headers and then stalls mid-generation
    // must still hit the timeout, and a cancelled run must actually kill the
    // in-flight body stream — not wait on it forever.
    const json = await this.send(buildBody(this.cfg, req, false), req.signal, async (res) => {
      try {
        return (await res.json()) as unknown;
      } catch (e) {
        throw new ModelProtocolError(`response was not JSON: ${e instanceof Error ? e.message : String(e)}`);
      }
    });
    const choice = (json as { choices?: unknown[] }).choices?.[0] as
      | { message?: { content?: unknown; tool_calls?: unknown }; finish_reason?: unknown }
      | undefined;
    if (!choice?.message) throw new ModelProtocolError('response had no choices[0].message');
    return {
      content: typeof choice.message.content === 'string' ? choice.message.content : '',
      toolCalls: parseToolCalls(choice.message.tool_calls),
      finishReason: mapFinishReason(choice.finish_reason),
      usage: parseUsage((json as { usage?: unknown }).usage),
      model: typeof (json as { model?: unknown }).model === 'string' ? (json as { model: string }).model : this.model,
    };
  }

  async *stream(req: CompletionRequest): AsyncIterable<ModelStreamChunk> {
    // Same arming rule as complete(): the deadline + caller-abort must cover
    // the whole SSE body, not just the headers. A generator can't run inside
    // attempt()'s consume callback, so arm an equivalent window here. No
    // retry once bytes have been yielded — a mid-stream failure surfaces.
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.cfg.timeoutMs);
    const onCallerAbort = () => controller.abort();
    if (req.signal?.aborted) controller.abort();
    else req.signal?.addEventListener('abort', onCallerAbort, { once: true });

    try {
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(this.cfg.apiKey ? { authorization: `Bearer ${this.cfg.apiKey}` } : {}),
            ...this.cfg.headers,
          },
          body: buildBody(this.cfg, req, true),
          signal: controller.signal,
        });
      } catch (e) {
        if (timedOut) throw new ModelTimeoutError(this.cfg.timeoutMs);
        if (req.signal?.aborted) throw e;
        throw new ModelTransportError(e);
      }
      if (!res.ok) return await this.classifyError(res);
      if (!res.body) throw new ModelProtocolError('streaming response had no body');

      const decoder = new TextDecoder();
      let buffer = '';
      try {
        for await (const bytes of res.body as AsyncIterable<Uint8Array>) {
          buffer += decoder.decode(bytes as Uint8Array, { stream: true });
          let nl: number;
          while ((nl = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (data === '[DONE]') return;
            const chunk = this.parseStreamLine(data);
            if (chunk) yield chunk;
          }
        }
      } catch (e) {
        if (timedOut) throw new ModelTimeoutError(this.cfg.timeoutMs);
        throw e;
      }
      // A final data line without a trailing newline must not be dropped.
      const tail = buffer.trim();
      if (tail.startsWith('data:')) {
        const data = tail.slice(5).trim();
        if (data !== '[DONE]') {
          const chunk = this.parseStreamLine(data);
          if (chunk) yield chunk;
        }
      }
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onCallerAbort);
    }
  }

  private parseStreamLine(data: string): ModelStreamChunk | null {
    let json: unknown;
    try {
      json = JSON.parse(data);
    } catch {
      return null; // tolerate keep-alive / non-JSON lines
    }
    // Usage arrives (with stream_options.include_usage) on a FINAL chunk whose
    // `choices` is empty — it must not be dropped by the choice guard below.
    const usage = (json as { usage?: unknown }).usage != null ? parseUsage((json as { usage?: unknown }).usage) : undefined;
    const choice = (json as { choices?: unknown[] }).choices?.[0] as
      | { delta?: { content?: unknown; tool_calls?: unknown }; finish_reason?: unknown }
      | undefined;
    if (!choice) return usage ? { delta: '', usage } : null;
    const delta = typeof choice.delta?.content === 'string' ? choice.delta.content : '';
    const finishReason = choice.finish_reason != null ? mapFinishReason(choice.finish_reason) : undefined;
    // Tool-call fragments: each carries an index; id/name open a call, then
    // argument slices accumulate on it. Assembly happens in streamComplete.
    const rawCalls = Array.isArray(choice.delta?.tool_calls) ? (choice.delta.tool_calls as unknown[]) : [];
    const toolCallDeltas = rawCalls
      .map((raw, position): ModelToolCallDelta | null => {
        const c = raw as {
          index?: unknown;
          id?: unknown;
          extra_content?: unknown;
          function?: { name?: unknown; arguments?: unknown };
        };
        // `index` is how OpenAI correlates fragments of the same call across
        // chunks, but it is NOT universal: Gemini's OpenAI-compatible stream
        // puts `index` on the *choice* and emits each tool call whole, with no
        // index on the call itself. Requiring it dropped every Gemini tool
        // call silently — the run saw empty assistant turns and stalled. Fall
        // back to the array position, which is correct for whole-call chunks
        // and unchanged for providers that do send an index.
        const idx = typeof c.index === 'number' ? c.index : position;
        if (!c.id && !c.function?.name && !c.function?.arguments) return null;
        return {
          index: idx,
          ...(typeof c.id === 'string' && c.id ? { id: c.id } : {}),
          ...(typeof c.function?.name === 'string' && c.function.name ? { name: c.function.name } : {}),
          ...(typeof c.function?.arguments === 'string' && c.function.arguments ? { argumentsDelta: c.function.arguments } : {}),
          ...(c.extra_content !== undefined ? { providerExtra: c.extra_content } : {}),
        };
      })
      .filter((c): c is ModelToolCallDelta => c !== null);
    if (!delta && !finishReason && !toolCallDeltas.length && !usage) return null;
    return {
      delta,
      ...(toolCallDeltas.length ? { toolCallDeltas } : {}),
      ...(finishReason ? { finishReason } : {}),
      ...(usage ? { usage } : {}),
    };
  }

  /** One full HTTP exchange (headers AND body, via `consume`) with deadline +
   *  bounded retry on retryable failures. A timeout mid-body retries just like
   *  a timeout on headers. */
  private async send<T>(
    body: string,
    callerSignal: AbortSignal | undefined,
    consume: (res: Response) => Promise<T>,
  ): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.cfg.maxRetries; attempt++) {
      try {
        return await this.attempt(body, callerSignal, consume);
      } catch (e) {
        lastErr = e;
        const retryable = e instanceof Object && 'retryable' in e && (e as { retryable: boolean }).retryable;
        if (!retryable || attempt === this.cfg.maxRetries) throw e;
        // Honour the provider's own answer when it gave one. Exponential
        // back-off is a guess for a transient blip; a rate limiter knows
        // exactly when its bucket refills, and against a per-MINUTE token
        // budget our 250ms guess is three orders of magnitude short.
        // Capped so a provider asking for an hour cannot hang a run — beyond
        // the cap we fail and let the caller decide.
        const stated = e instanceof ModelRateLimitError ? e.retryAfterMs : undefined;
        const backoff = this.cfg.retryBaseMs * 2 ** attempt;
        await this.sleep(Math.min(Math.max(stated ?? backoff, backoff), MAX_RETRY_AFTER_MS));
      }
    }
    throw lastErr; // unreachable, but keeps the type checker honest
  }

  private async attempt<T>(
    body: string,
    callerSignal: AbortSignal | undefined,
    consume: (res: Response) => Promise<T>,
  ): Promise<T> {
    // The deadline and the caller-abort listener stay armed across the WHOLE
    // exchange — headers and body. Disarming after headers (the old shape) let
    // a server that stalls mid-generation hang the run forever, unkillable
    // even by cancel, because nothing was left wired to abort the body stream.
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.cfg.timeoutMs);
    const onCallerAbort = () => controller.abort();
    // A signal that aborted BEFORE we attach the listener would otherwise let
    // a cancelled run's request grind on to the full timeout.
    if (callerSignal?.aborted) controller.abort();
    else callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

    try {
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(this.cfg.apiKey ? { authorization: `Bearer ${this.cfg.apiKey}` } : {}),
            ...this.cfg.headers,
          },
          body,
          signal: controller.signal,
        });
      } catch (e) {
        if (timedOut) throw new ModelTimeoutError(this.cfg.timeoutMs);
        if (callerSignal?.aborted) throw e; // caller cancelled — propagate, don't wrap/retry
        throw new ModelTransportError(e);
      }
      if (!res.ok) return await this.classifyError(res); // always throws

      try {
        // Race the body read against the abort signal: aborting the controller
        // errors a real fetch body stream, but the race makes the deadline
        // authoritative even against a body that ignores the abort.
        return await Promise.race([consume(res), abortRejection(controller.signal)]);
      } catch (e) {
        // An aborted body read surfaces as a fetch/stream error — map it to
        // the same typed outcomes as a header-phase abort.
        if (timedOut) throw new ModelTimeoutError(this.cfg.timeoutMs);
        if (callerSignal?.aborted) throw e;
        throw e; // consume's own typed errors (e.g. protocol) pass through
      }
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  }

  /** Map a non-2xx response to a typed error. Always throws. */
  private async classifyError(res: Response): Promise<never> {
    if (res.status === 401 || res.status === 403) throw new ModelAuthError(res.status);
    if (res.status === 429) throw new ModelRateLimitError(res.status, parseRetryAfterMs(res.headers));
    if (res.status >= 500) throw new ModelUnavailableError(res.status);
    const text = await res.text().catch(() => '');
    throw new ModelRequestError(res.status, text);
  }
}

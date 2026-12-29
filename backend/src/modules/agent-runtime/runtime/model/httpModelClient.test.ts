import { describe, it, expect, vi } from 'vitest';
import { HttpModelClient } from './httpModelClient';
import {
  ModelAuthError,
  ModelProtocolError,
  ModelRateLimitError,
  ModelRequestError,
  ModelTimeoutError,
  ModelTransportError,
  ModelUnavailableError,
} from './errors';
import type { CompletionRequest } from './types';

/** A minimal fake Response good enough for the client's needs. */
function fakeJson(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => payload,
    text: async () => (typeof payload === 'string' ? payload : JSON.stringify(payload)),
  } as unknown as Response;
}

function fakeStream(chunks: string[]): Response {
  const enc = new TextEncoder();
  async function* gen() {
    for (const c of chunks) yield enc.encode(c);
  }
  return { ok: true, status: 200, body: gen() } as unknown as Response;
}

/** A fetch stub that plays a queue of responses/errors and records its calls. */
function queueFetch(responses: Array<Response | Error>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (r instanceof Error) throw r;
    return r;
  }) as unknown as typeof fetch;
  return Object.assign(fn, { calls });
}

const REQ: CompletionRequest = { messages: [{ role: 'user', content: 'hi' }] };

function client(fetchImpl: typeof fetch, over: Record<string, unknown> = {}) {
  return new HttpModelClient({
    baseUrl: 'http://local/v1',
    model: 'm1',
    fetchImpl,
    sleepImpl: vi.fn().mockResolvedValue(undefined),
    ...over,
  });
}

describe('HttpModelClient.complete', () => {
  it('maps content, usage, finishReason, and served model', async () => {
    const f = queueFetch([
      fakeJson({
        model: 'm1-actual',
        choices: [{ message: { content: 'hello' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
      }),
    ]);
    const res = await client(f).complete(REQ);
    expect(res).toEqual({
      content: 'hello',
      toolCalls: [],
      finishReason: 'stop',
      usage: { promptTokens: 7, completionTokens: 3, totalTokens: 10 },
      model: 'm1-actual',
    });
  });

  // Phase 1 caching. The default must stay byte-for-byte what it was: a
  // dialect field broadcast to a strict provider is a 400 on every request,
  // which is a worse outcome than never caching at all.
  it('sends no cache field by default', async () => {
    const f = queueFetch([fakeJson({ choices: [{ message: { content: 'x' }, finish_reason: 'stop' }], usage: {} })]);
    await client(f).complete({ messages: [{ role: 'system', content: 'stable prefix' }, { role: 'user', content: 'hi' }] });
    const body = JSON.parse(f.calls[0].init.body as string);
    expect(JSON.stringify(body)).not.toContain('cache_control');
    expect(body.messages[0]).toEqual({ role: 'system', content: 'stable prefix' });
  });

  it('marks the system prefix when the anthropic dialect is opted into', async () => {
    const f = queueFetch([fakeJson({ choices: [{ message: { content: 'x' }, finish_reason: 'stop' }], usage: {} })]);
    await client(f, { promptCache: 'anthropic' }).complete({
      messages: [{ role: 'system', content: 'stable prefix' }, { role: 'user', content: 'hi' }],
    });
    const body = JSON.parse(f.calls[0].init.body as string);
    expect(body.messages[0]).toEqual({
      role: 'system',
      content: [{ type: 'text', text: 'stable prefix', cache_control: { type: 'ephemeral' } }],
    });
    // Exactly one breakpoint, and never on the volatile tail.
    expect(JSON.stringify(body.messages.slice(1))).not.toContain('cache_control');
  });

  it('marks nothing when there is no system message to cache', async () => {
    const f = queueFetch([fakeJson({ choices: [{ message: { content: 'x' }, finish_reason: 'stop' }], usage: {} })]);
    await client(f, { promptCache: 'anthropic' }).complete({ messages: [{ role: 'user', content: 'hi' }] });
    const body = JSON.parse(f.calls[0].init.body as string);
    expect(JSON.stringify(body)).not.toContain('cache_control');
    expect(body.messages[0]).toEqual({ role: 'user', content: 'hi' });
  });

  // Phase 1 accounting: without this the cost metric cannot see caching work.
  it('reads cached prompt tokens from prompt_tokens_details', async () => {
    const f = queueFetch([
      fakeJson({
        choices: [{ message: { content: 'hello' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 3, total_tokens: 103, prompt_tokens_details: { cached_tokens: 80 } },
      }),
    ]);
    const res = await client(f).complete(REQ);
    expect(res.usage.cachedInputTokens).toBe(80);
    // A subset, not an addition — promptTokens still counts all 100.
    expect(res.usage.promptTokens).toBe(100);
  });

  // "Not reported" and "reported zero" are different claims: the first says
  // nothing about whether caching works, the second says it missed.
  it('leaves cached tokens undefined when the provider omits the detail', async () => {
    const f = queueFetch([
      fakeJson({
        choices: [{ message: { content: 'hello' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 3, total_tokens: 103 },
      }),
    ]);
    const res = await client(f).complete(REQ);
    expect(res.usage.cachedInputTokens).toBeUndefined();
    expect('cachedInputTokens' in res.usage).toBe(false);
  });

  it('parses tool calls and reports tool_calls finish reason', async () => {
    const f = queueFetch([
      fakeJson({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{"path":"a.ts"}' } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
    ]);
    const res = await client(f).complete(REQ);
    expect(res.content).toBe('');
    expect(res.finishReason).toBe('tool_calls');
    expect(res.toolCalls).toEqual([{ id: 'c1', name: 'read', arguments: '{"path":"a.ts"}' }]);
  });

  it('sends an OpenAI-compatible body with tools, auth header, and the right URL', async () => {
    const f = queueFetch([fakeJson({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })]);
    await client(f, { apiKey: 'sk-test' }).complete({
      messages: [{ role: 'user', content: 'go' }],
      tools: [{ name: 'grep', description: 'search', parameters: { type: 'object' } }],
      toolChoice: 'auto',
      temperature: 0.2,
      maxTokens: 256,
    });
    expect(f.calls[0].url).toBe('http://local/v1/chat/completions');
    expect((f.calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer sk-test');
    const body = JSON.parse(f.calls[0].init.body as string);
    expect(body.model).toBe('m1');
    expect(body.stream).toBe(false);
    expect(body.tool_choice).toBe('auto');
    expect(body.tools[0].function.name).toBe('grep');
    expect(body.temperature).toBe(0.2);
    expect(body.max_tokens).toBe(256);
  });

  it('serializes assistant tool calls and tool results back onto the wire', async () => {
    const f = queueFetch([fakeJson({ choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] })]);
    await client(f).complete({
      messages: [
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read', arguments: '{}' }] },
        { role: 'tool', content: 'file body', toolCallId: 'c1', name: 'read' },
      ],
    });
    const body = JSON.parse(f.calls[0].init.body as string);
    expect(body.messages[0].tool_calls[0]).toEqual({ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } });
    expect(body.messages[1]).toEqual({ role: 'tool', tool_call_id: 'c1', content: 'file body' });
  });

  it('throws ModelProtocolError on a 2xx with no choices', async () => {
    const f = queueFetch([fakeJson({ choices: [] })]);
    await expect(client(f).complete(REQ)).rejects.toBeInstanceOf(ModelProtocolError);
  });
});

describe('HttpModelClient error classification & retries', () => {
  it('maps 401 to a non-retryable ModelAuthError (no retry)', async () => {
    const f = queueFetch([fakeJson('nope', 401)]);
    await expect(client(f).complete(REQ)).rejects.toBeInstanceOf(ModelAuthError);
    expect(f.calls).toHaveLength(1);
  });

  it('maps a 400 to ModelRequestError carrying the body, no retry', async () => {
    const f = queueFetch([fakeJson('bad tool schema', 400)]);
    const err = await client(f).complete(REQ).catch((e) => e);
    expect(err).toBeInstanceOf(ModelRequestError);
    expect((err as ModelRequestError).message).toContain('bad tool schema');
    expect(f.calls).toHaveLength(1);
  });

  it('retries a 429 then succeeds', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const f = queueFetch([fakeJson('slow down', 429), fakeJson({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })]);
    const res = await client(f, { sleepImpl: sleep }).complete(REQ);
    expect(res.content).toBe('ok');
    expect(f.calls).toHaveLength(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('exhausts retries on persistent 503 and throws ModelUnavailableError', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const f = queueFetch([fakeJson('down', 503)]);
    await expect(client(f, { sleepImpl: sleep, maxRetries: 2 }).complete(REQ)).rejects.toBeInstanceOf(ModelUnavailableError);
    expect(f.calls).toHaveLength(3); // 1 + 2 retries
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('wraps a transport failure as a retryable ModelTransportError', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const f = queueFetch([new TypeError('socket hang up')]);
    await expect(client(f, { sleepImpl: sleep, maxRetries: 1 }).complete(REQ)).rejects.toBeInstanceOf(ModelTransportError);
    expect(f.calls).toHaveLength(2);
  });

  it('propagates a caller cancellation without wrapping or retrying', async () => {
    const abortErr = new DOMException('aborted', 'AbortError');
    const f = queueFetch([abortErr]);
    const signal = AbortSignal.abort();
    await expect(client(f).complete({ ...REQ, signal })).rejects.toBe(abortErr);
    expect(f.calls).toHaveLength(1);
  });

  it('raises ModelTimeoutError when the deadline fires', async () => {
    // A fetch that never resolves until its signal aborts → our timeout trips it.
    const hangFetch = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      })) as unknown as typeof fetch;
    await expect(client(hangFetch, { timeoutMs: 5, maxRetries: 0 }).complete(REQ)).rejects.toBeInstanceOf(ModelTimeoutError);
  });
});

describe('HttpModelClient.stream', () => {
  it('yields text deltas and a terminal finish reason', async () => {
    const f = queueFetch([
      fakeStream([
        'data: {"choices":[{"delta":{"content":"Hel"}}]}\n',
        'data: {"choices":[{"delta":{"content":"lo"}}]}\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n',
        'data: [DONE]\n',
      ]),
    ]);
    const chunks = [];
    for await (const c of client(f).stream(REQ)) chunks.push(c);
    expect(chunks.map((c) => c.delta).join('')).toBe('Hello');
    expect(chunks.at(-1)?.finishReason).toBe('stop');
  });

  it('requests a streaming body with usage included', async () => {
    const f = queueFetch([fakeStream(['data: [DONE]\n'])]);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    for await (const _ of client(f).stream(REQ)) { /* drain */ }
    const body = JSON.parse(f.calls[0].init.body as string);
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
  });
});

describe('HttpModelClient construction', () => {
  it('requires baseUrl and model', () => {
    expect(() => new HttpModelClient({ baseUrl: '', model: 'm', fetchImpl: queueFetch([]) })).toThrow(/baseUrl/);
    expect(() => new HttpModelClient({ baseUrl: 'x', model: '', fetchImpl: queueFetch([]) })).toThrow(/model/);
  });
});

// ─── Gateway flight recorder (PR6) ───────────────────────────────────────────

describe('gateway audit (routeContext)', () => {
  const OK_PAYLOAD = {
    choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
  const DECISION = { source: 'default', reason: 'first configured tier' };

  it('logs a request row when routeContext is attached', async () => {
    const audit = await import('../../../../services/gatewayAudit.service');
    const spy = vi.spyOn(audit, 'logModelRequest').mockImplementation(() => {});
    const client = new HttpModelClient({
      baseUrl: 'http://x', model: 'm', providerKind: 'LOCAL',
      routeContext: { organizationId: 'org1', runId: 'r1', decision: DECISION },
      fetchImpl: vi.fn(async () => fakeJson(OK_PAYLOAD)),
    });
    await client.complete({ messages: [{ role: 'user', content: 'q' }] } as CompletionRequest);
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: 'org1', runId: 'r1', providerKind: 'LOCAL', model: 'm',
      outcome: 'ok', routeDecision: DECISION,
      inputTokens: 10, outputTokens: 5,
      estimatedCostUsdMicros: 0, // LOCAL = sovereign = zero marginal cost
      latencyMs: expect.any(Number),
    }));
    spy.mockRestore();
  });

  it('counts what a request had used when it is cut off in the middle', async () => {
    const audit = await import('../../../../services/gatewayAudit.service');
    const spy = vi.spyOn(audit, 'logModelRequest').mockImplementation(() => {});
    const f = queueFetch([fakeStream(['data: {"choices":[{"delta":{"content":"Hello there, this is a long answer"}}]}\n', 'data: {"choices":[{"delta":{"content":"more"}}]}\n'])]);
    const c = new HttpModelClient({ baseUrl: 'http://x/v1', model: 'm', fetchImpl: f as unknown as typeof fetch, providerKind: 'FRONTIER', routeContext: { organizationId: '', decision: DECISION } });
    for await (const _ of c.stream(REQ)) break; // eslint-disable-line no-unreachable-loop -- the reader walks away
    const row = spy.mock.calls[0][0];
    expect(row.outcome).toBe('error');
    expect(row.inputTokens).toBeGreaterThan(0);
    expect(row.outputTokens).toBeGreaterThan(5);
    spy.mockRestore();
  });

  it('logs errors too, and never logs without routeContext', async () => {
    const audit = await import('../../../../services/gatewayAudit.service');
    const spy = vi.spyOn(audit, 'logModelRequest').mockImplementation(() => {});

    const failing = new HttpModelClient({
      baseUrl: 'http://x', model: 'm', providerKind: 'FRONTIER', maxRetries: 0,
      routeContext: { organizationId: 'org1', decision: DECISION },
      fetchImpl: vi.fn(async () => fakeJson({ error: 'down' }, 500)),
    });
    await expect(failing.complete({ messages: [] } as unknown as CompletionRequest)).rejects.toThrow();
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error', estimatedCostUsdMicros: null }));

    spy.mockClear();
    const contextless = new HttpModelClient({
      baseUrl: 'http://x', model: 'm', providerKind: 'LOCAL',
      fetchImpl: vi.fn(async () => fakeJson(OK_PAYLOAD)),
    });
    await contextless.complete({ messages: [{ role: 'user', content: 'q' }] } as CompletionRequest);
    expect(spy).not.toHaveBeenCalled(); // probes/tests never touch the DB
    spy.mockRestore();
  });
});

describe('mid-run budget gate (FRONTIER)', () => {
  it('an exhausted budget fails the completion with a typed, non-retryable error', async () => {
    const { clearBudgetCheckCache } = await import('./httpModelClient');
    const budget = await import('../../../../services/gatewayBudget.service');
    clearBudgetCheckCache();
    const spy = vi.spyOn(budget, 'checkFrontierBudget').mockResolvedValue({
      allowed: false, reason: 'org frontier budget exhausted (5/5 µUSD this month)',
      orgSpendUsdMicros: 5, orgLimitUsdMicros: 5, agentSpendUsdMicros: null, agentLimitUsdMicros: null, unpricedRequests: 0,
    });
    const fetchSpy = vi.fn(async () => fakeJson({}));
    const client = new HttpModelClient({
      baseUrl: 'http://x', model: 'gpt-4o-mini', providerKind: 'FRONTIER', apiKey: 'k',
      routeContext: { organizationId: 'org1', agentId: 'a1', decision: { source: 'default', reason: 'x' } },
      fetchImpl: fetchSpy as never,
    });
    const { ModelBudgetError } = await import('./errors');
    await expect(client.complete({ messages: [] } as never)).rejects.toBeInstanceOf(ModelBudgetError);
    expect(fetchSpy).not.toHaveBeenCalled(); // blocked BEFORE spending
    // Throttle: a second call inside the TTL uses the cache, not another query.
    await expect(client.complete({ messages: [] } as never)).rejects.toBeInstanceOf(ModelBudgetError);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    clearBudgetCheckCache();
  });

  it('sovereign tiers and context-less clients never consult the budget', async () => {
    const { clearBudgetCheckCache } = await import('./httpModelClient');
    const budget = await import('../../../../services/gatewayBudget.service');
    clearBudgetCheckCache();
    const spy = vi.spyOn(budget, 'checkFrontierBudget');
    const ok = { choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }], usage: {} };
    const local = new HttpModelClient({
      baseUrl: 'http://x', model: 'qwen', providerKind: 'LOCAL',
      routeContext: { organizationId: 'org1', decision: { source: 'default', reason: 'x' } },
      fetchImpl: vi.fn(async () => fakeJson(ok)),
    });
    await local.complete({ messages: [] } as never);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('deadline/abort covers the body read (not just headers)', () => {
  it('a response body that stalls forever hits the timeout instead of hanging the run', async () => {
    // Headers arrive instantly; json() never settles — the old shape disarmed
    // the deadline after headers and hung here forever.
    const stalled = {
      ok: true,
      status: 200,
      json: () => new Promise(() => {}),
    } as unknown as Response;
    const c = client(queueFetch([stalled]), { timeoutMs: 20, maxRetries: 0 });
    await expect(c.complete(REQ)).rejects.toBeInstanceOf(ModelTimeoutError);
  });

  it('cancelling the run aborts a stalled body read (propagates, not wrapped)', async () => {
    const stalled = {
      ok: true,
      status: 200,
      json: () => new Promise(() => {}),
    } as unknown as Response;
    const c = client(queueFetch([stalled]), { timeoutMs: 10_000, maxRetries: 0 });
    const ac = new AbortController();
    const p = c.complete({ ...REQ, signal: ac.signal });
    setTimeout(() => ac.abort(), 10);
    await expect(p).rejects.toThrow(/aborted/);
  });

  it('a timeout mid-body is retried like a header timeout, then succeeds', async () => {
    const stalled = {
      ok: true,
      status: 200,
      json: () => new Promise(() => {}),
    } as unknown as Response;
    const ok = fakeJson({ choices: [{ message: { content: 'recovered' }, finish_reason: 'stop' }], usage: {} });
    const c = client(queueFetch([stalled, ok]), { timeoutMs: 20, maxRetries: 1 });
    const out = await c.complete(REQ);
    expect(out.content).toBe('recovered');
  });
});

describe('stream tail flush', () => {
  it('a final data line without a trailing newline is not dropped', async () => {
    const chunks = [
      'data: {"choices":[{"delta":{"content":"a"}}]}\n',
      'data: {"choices":[{"delta":{"content":"b"},"finish_reason":"stop"}]}', // no trailing \n
    ];
    const c = client(queueFetch([fakeStream(chunks)]));
    const got: string[] = [];
    for await (const chunk of c.stream(REQ)) got.push(chunk.delta);
    expect(got.join('')).toBe('ab');
  });
});

// ─── Back-off must match the limiter, not a guess ───────────────────────────

describe('a rate limit is waited out for as long as the provider says', () => {
  const ok = () => fakeJson({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: {} });
  const limited = (headers: Record<string, string>) => fakeJson({ error: 'slow down' }, 429, headers);

  it('honours the stated wait instead of the 250ms guess', async () => {
    // Groq's free tier is 8,000 tokens per MINUTE. An agentic run resends its
    // transcript every turn, so it drains the bucket mid-flight and needs ~a
    // minute of refill — the exponential guess is three orders of magnitude
    // short, and all three tries burn in under a second.
    const sleep = vi.fn().mockResolvedValue(undefined);
    const f = queueFetch([limited({ 'x-ratelimit-reset-tokens': '45s' }), ok()]);
    await client(f, { sleepImpl: sleep }).complete(REQ);
    expect(sleep).toHaveBeenCalledWith(45_000);
  });

  it('keeps its own back-off when the provider says nothing', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const f = queueFetch([limited({}), ok()]);
    await client(f, { sleepImpl: sleep }).complete(REQ);
    expect(sleep).toHaveBeenCalledWith(250);
  });

  it('never waits LESS than its own back-off', async () => {
    // A provider reporting a bucket that is nearly refilled must not turn the
    // retry into a hot loop.
    const sleep = vi.fn().mockResolvedValue(undefined);
    const f = queueFetch([limited({ 'x-ratelimit-reset-tokens': '5ms' }), ok()]);
    await client(f, { sleepImpl: sleep }).complete(REQ);
    expect(sleep).toHaveBeenCalledWith(250);
  });

  it('caps an absurd wait rather than parking the run', async () => {
    // 46m is a real value this provider returns for its request bucket.
    // Honouring it literally would hang a run for the better part of an hour.
    const sleep = vi.fn().mockResolvedValue(undefined);
    const f = queueFetch([limited({ 'x-ratelimit-reset-requests': '46m4.8s' }), ok()]);
    await client(f, { sleepImpl: sleep }).complete(REQ);
    expect(sleep).toHaveBeenCalledWith(90_000);
  });

  it('still gives up after the bounded number of tries', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const f = queueFetch([limited({ 'retry-after': '1' })]);
    await expect(client(f, { sleepImpl: sleep }).complete(REQ)).rejects.toBeInstanceOf(ModelRateLimitError);
    expect(f.calls).toHaveLength(3); // 1 + maxRetries
  });
});

import { ollamaBody } from './ollamaWire';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpModelClient } from './httpModelClient';
import { describeModelRuntime, limitsForWindow, resetModelRuntimeCache } from './modelRuntime';
import { checkReadiness } from './modelReadiness';
import { streamComplete } from './streamComplete';
import { isMalformedToolCallRejection, ModelRepeatingError, ModelContextOverflowError } from './errors';
import type { CompletionRequest } from './types';

type Routes = Record<string, unknown>;
/** A server that answers the given paths and 404s the rest. */
function server(routes: Routes) {
  const calls: { path: string; body?: Record<string, unknown> }[] = [];
  const fn = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    calls.push({ path, ...(init?.body ? { body: JSON.parse(init.body as string) as Record<string, unknown> } : {}) });
    const hit = routes[path];
    if (hit instanceof Response) return hit.clone();
    return new Response(JSON.stringify(hit ?? {}), { status: hit === undefined ? 404 : 200 });
  }) as unknown as typeof fetch;
  return Object.assign(fn, { calls });
}
const OLLAMA: Routes = {
  '/api/version': { version: '0.40.25' },
  '/api/show': { capabilities: ['completion', 'tools'], model_info: { 'granite.context_length': 1_048_576 } },
};
const local = { kind: 'LOCAL' as const, baseUrl: 'http://box:11434/v1', model: 'm' };
const describeIt = (routes: Routes, over = {}, env = {}) => describeModelRuntime({ ...local, env: env as NodeJS.ProcessEnv, fetchImpl: server(routes), ...over });

beforeEach(() => resetModelRuntimeCache());

describe('describeModelRuntime', () => {
  it('recognises Ollama and asks for a window that fits agent work', async () => {
    expect(await describeIt(OLLAMA)).toEqual({
      wire: 'ollama',
      limits: { contextWindow: 32_768, replyTokens: 8_192, promptTokens: 24_576, modelMax: 1_048_576, temperature: 0.2 },
      supportsTools: true,
      installed: true,
    });
  });

  it('never asks for more than the model supports, and keeps a window set in the Modelfile', async () => {
    const show = (extra: object) => ({ ...OLLAMA, '/api/show': { model_info: { 'x.context_length': 8_192 }, ...extra } });
    expect((await describeIt(show({}))).limits?.contextWindow).toBe(8_192);
    resetModelRuntimeCache();
    expect((await describeIt(show({ parameters: 'stop "x"\nnum_ctx                        6000' }))).limits?.contextWindow).toBe(6_000);
  });

  it('keeps a temperature set in the Modelfile', async () => {
    const show = (extra: object) => ({ ...OLLAMA, '/api/show': { model_info: { 'x.context_length': 8_192 }, ...extra } });
    expect((await describeIt(show({ parameters: 'temperature                    0.6' }))).limits).not.toHaveProperty('temperature');
  });


  it('gives the operator the prompt budget they set, plus room for the reply', async () => {
    const { limits } = await describeIt(OLLAMA, {}, { LUMEY_MODEL_CONTEXT_TOKENS: '60000' });
    expect(limits?.promptTokens).toBe(60_000);
    expect(limits!.contextWindow).toBeGreaterThanOrEqual(limits!.promptTokens + limits!.replyTokens);
  });

  it('reads the window from vLLM, OpenRouter and llama.cpp', async () => {
    const list = (row: object) => ({ '/v1/models': { data: [{ id: 'm', ...row }] } });
    expect((await describeIt(list({ max_model_len: 40_960 }))).limits?.contextWindow).toBe(40_960);
    expect((await describeIt(list({ context_length: 1_000_000 }), { kind: 'FRONTIER' })).limits?.promptTokens).toBe(128_000);
    resetModelRuntimeCache();
    expect((await describeIt({ ...list({}), '/props': { default_generation_settings: { n_ctx: 16_384 } } })).limits?.contextWindow).toBe(16_384);
  });

  it('says nothing about a server that says nothing, and never throws', async () => {
    expect(await describeIt({})).toEqual({ wire: 'openai', limits: null, supportsTools: null, installed: null });
    const down = (async () => { throw new Error('refused'); }) as unknown as typeof fetch;
    expect((await describeIt({}, { fetchImpl: down, model: 'other' })).limits).toBeNull();
  });

  it('asks once for many runs', async () => {
    const f = server(OLLAMA);
    await Promise.all([1, 2, 3].map(() => describeIt({}, { fetchImpl: f })));
    expect(f.calls.filter((c) => c.path === '/api/version')).toHaveLength(1);
  });

  it('always leaves room for a reply', () => {
    for (const w of [2_048, 4_096, 32_768, 1_000_000]) {
      const l = limitsForWindow(w);
      expect(l.promptTokens + l.replyTokens).toBeLessThanOrEqual(w);
    }
    expect(limitsForWindow(4_096, 999_999).promptTokens).toBe(3_072);
  });
});

describe('checkReadiness', () => {
  const check = (routes: Routes) => checkReadiness('LOCAL', 'm', { LUMEY_LOCAL_MODEL: 'm' } as NodeJS.ProcessEnv, server(routes));

  it('passes a model that is ready', async () => {
    const r = await check({ ...OLLAMA, '/api/ps': { models: [{ name: 'm:latest', size: 100, size_vram: 97 }] } });
    expect(r).toMatchObject({ contextWindow: 32_768, supportsTools: true, gpuPercent: 97, warnings: [] });
  });

  it('explains what is wrong and what to do', async () => {
    const r = await check({
      '/api/version': { version: '1' },
      '/api/show': { capabilities: ['completion'], model_info: { 'x.context_length': 4_096 } },
      '/api/ps': { models: [{ model: 'm', size: 100, size_vram: 40 }] },
    });
    expect(r!.warnings.join('\n')).toMatch(/cannot call tools[\s\S]*4,096 tokens is small[\s\S]*Only 40%/);
    const missing = await check({ '/api/version': { version: '1' } });
    expect(missing!.warnings[0]).toContain('ollama pull m');
  });
});

describe('HttpModelClient speaking to Ollama', () => {
  const limits = limitsForWindow(32_768);
  const make = (f: typeof fetch) => new HttpModelClient({ baseUrl: 'http://box:11434/v1', model: 'm', wire: 'ollama', limits, fetchImpl: f, maxRetries: 0 });
  const req: CompletionRequest = {
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'read_file', arguments: '{"path":"x"}' }], reasoning: { model: 'm', field: 'thinking', text: 'look first' } },
      { role: 'tool', content: 'data', toolCallId: 'a', name: 'read_file' },
    ],
    tools: [{ name: 'read_file', description: 'd', parameters: { type: 'object' } }],
  };
  const line = (o: object) => `${JSON.stringify(o)}\n`;
  const call = (name: string, args: object) => ({ function: { name, arguments: args } });

  it('sets the window, refuses silent cuts, and translates the conversation', async () => {
    const f = server({ '/api/chat': { message: { content: 'ok' }, done: true, done_reason: 'stop', prompt_eval_count: 100, prompt_eval_cached_count: 90, eval_count: 5 } });
    const out = await make(f).complete(req);
    expect(f.calls[0].path).toBe('/api/chat');
    expect(f.calls[0].body).toMatchObject({ truncate: false, options: { num_ctx: 32_768, num_predict: 8_192 } });
    const messages = f.calls[0].body!.messages as Record<string, unknown>[];
    expect(messages[1]).toMatchObject({ thinking: 'look first', tool_calls: [{ id: 'a', function: { name: 'read_file', arguments: { path: 'x' } } }] });
    expect(messages[2]).toEqual({ role: 'tool', content: 'data', tool_call_id: 'a', tool_name: 'read_file' });
    expect(out.usage).toEqual({ promptTokens: 100, completionTokens: 5, totalTokens: 105, cachedInputTokens: 90 });
  });

  it('uses the steady temperature unless the request names one', () => {
    const limits = { contextWindow: 8, promptTokens: 6, replyTokens: 2, temperature: 0.2 };
    const sent = (temperature?: number) => JSON.parse(ollamaBody('m', { messages: [], ...(temperature === undefined ? {} : { temperature }) }, limits, false)).options.temperature;
    expect([sent(), sent(0)]).toEqual([0.2, 0]);
  });

  it('knows a model stuck on repeat from a server that is down', async () => {
    const f = server({ '/api/chat': new Response('{"error":"prediction aborted, token repeat limit reached"}', { status: 500 }) });
    await expect(make(f).complete(req)).rejects.toBeInstanceOf(ModelRepeatingError);
    expect(f.calls).toHaveLength(1);
  });

  it('gives an unreadable tool call to the agent instead of calling the server down', async () => {
    const f = server({ '/api/chat': new Response('{"error":"error parsing tool call: raw=\'{\' err=unexpected end of JSON input"}', { status: 500 }) });
    const err = await make(f).complete(req).catch((e: unknown) => e);
    expect(isMalformedToolCallRejection(err)).toBe(true);
    expect(f.calls).toHaveLength(1);
  });

  it('streams text, reasoning and several tool calls', async () => {
    const body = [
      line({ message: { thinking: 'hm' } }),
      line({ message: { content: 'Reading' } }),
      line({ message: { tool_calls: [call('read_file', { path: 'a' })] } }),
      line({ message: { tool_calls: [call('read_file', { path: 'b' })] } }),
      JSON.stringify({ message: { content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 9, eval_count: 1 }), // no final newline
    ].join('');
    const out = await streamComplete(make(server({ '/api/chat': new Response(body) })), req, () => {});
    expect(out).toMatchObject({ content: 'Reading', finishReason: 'tool_calls', reasoning: { model: 'm', text: 'hm' }, usage: { totalTokens: 10 } });
    expect(out.toolCalls.map((c) => c.arguments)).toEqual(['{"path":"a"}', '{"path":"b"}']);
    expect(new Set(out.toolCalls.map((c) => c.id)).size).toBe(2);
  });

  it('reports a prompt that does not fit, once', async () => {
    const f = server({ '/api/chat': new Response('{"error":"request (6031 tokens) exceeds the available context size (4096 tokens), try increasing it"}', { status: 400 }) });
    await expect(streamComplete(make(f), req, () => {})).rejects.toBeInstanceOf(ModelContextOverflowError);
    expect(f.calls).toHaveLength(1);
  });

  it('keeps another model\'s reasoning to itself', async () => {
    const f = server({ '/api/chat': { message: { content: 'ok' }, done: true, done_reason: 'stop' } });
    const foreign = { ...req, messages: req.messages.map((m) => (m.reasoning ? { ...m, reasoning: { ...m.reasoning, model: 'other' } } : m)) };
    await make(f).complete(foreign);
    expect(JSON.stringify(f.calls[0].body)).not.toContain('look first');
  });

  it('gives a slow stream its time as long as it keeps writing', async () => {
    const slow = async function* () {
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 25));
        yield new TextEncoder().encode(line({ message: { content: 'x' }, done: i === 5, done_reason: 'stop' }));
      }
    };
    const f = vi.fn(async () => ({ ok: true, status: 200, body: slow() })) as unknown as typeof fetch;
    const client = new HttpModelClient({ baseUrl: 'http://box/v1', model: 'm', wire: 'ollama', fetchImpl: f, timeoutMs: 90, maxRetries: 0 });
    expect((await streamComplete(client, req, () => {})).content).toBe('xxxxxx');
  });
});

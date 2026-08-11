/**
 * Phase 2.2 — differential testing across provider dialects.
 *
 * "OpenAI-compatible" is not one dialect. On 2026-08-08 two providers that both
 * claim the same wire format disagreed in ways that cost a day to find, and
 * both failed **silently** — the run looked healthy and produced empty
 * assistant turns:
 *
 *   1. Streamed tool calls: OpenAI puts `index` on each fragment; Gemini puts
 *      `index` on the *choice* and emits the call whole, with none on the call.
 *      The parser required it and discarded every Gemini tool call.
 *      Fixed in `httpModelClient.ts` with an array-position fallback.
 *   2. Gemini 3.x rejects any later turn whose function call omits the
 *      `thought_signature` it attached inside `extra_content`. Fixed with
 *      `ModelToolCall.providerExtra`, round-tripped opaquely.
 *
 * Neither fix had a regression test until this file. Both would regress
 * invisibly: nothing throws, no status is wrong, the agent simply stops acting.
 *
 * The method: express ONE logical turn in each dialect's wire shape and assert
 * the client normalises them to the same `ModelResponse`. Provider differences
 * belong in the fixtures; nothing above the client should be able to tell which
 * provider answered.
 *
 * Adding a provider means adding a `Dialect` entry, not new test bodies — every
 * property below then runs against it automatically.
 */
import { describe, it, expect, vi } from 'vitest';
import { HttpModelClient } from './httpModelClient';
import { streamComplete } from './streamComplete';
import type { CompletionRequest, ModelResponse } from './types';

// ─── The one scripted turn, in the abstract ──────────────────────────────────
// Assistant says something, then calls read_file. Everything below is this
// same turn wearing different provider clothes.
const TURN = {
  text: 'Reading the file.',
  callId: 'call_1',
  toolName: 'read_file',
  args: '{"path":"src/a.ts"}',
  usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
} as const;

/** Gemini attaches this and hard-rejects a later turn that drops it. */
const THOUGHT_SIGNATURE = { google: { thought_signature: 'sig-abc123' } };

interface Dialect {
  readonly name: string;
  /** Non-streaming response body for TURN. */
  readonly nonStreaming: unknown;
  /** SSE lines carrying TURN. */
  readonly streaming: readonly string[];
  /** Opaque payload the client must surface, or undefined if this dialect sends none. */
  readonly providerExtra: unknown;
}

const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n`;

const OPENAI: Dialect = {
  name: 'openai',
  providerExtra: undefined,
  nonStreaming: {
    choices: [
      {
        message: {
          content: TURN.text,
          tool_calls: [{ id: TURN.callId, type: 'function', function: { name: TURN.toolName, arguments: TURN.args } }],
        },
        finish_reason: 'tool_calls',
      },
    ],
    usage: TURN.usage,
  },
  streaming: [
    sse({ choices: [{ delta: { content: TURN.text } }] }),
    // `index` on every fragment; arguments arrive in slices.
    sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: TURN.callId, type: 'function', function: { name: TURN.toolName, arguments: '' } }] } }] }),
    sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] } }] }),
    sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"src/a.ts"}' } }] } }] }),
    sse({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
    sse({ choices: [], usage: TURN.usage }),
    'data: [DONE]\n',
  ],
};

const GEMINI: Dialect = {
  name: 'gemini',
  providerExtra: THOUGHT_SIGNATURE,
  nonStreaming: {
    choices: [
      {
        message: {
          content: TURN.text,
          tool_calls: [
            {
              id: TURN.callId,
              type: 'function',
              function: { name: TURN.toolName, arguments: TURN.args },
              extra_content: THOUGHT_SIGNATURE,
            },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
    usage: TURN.usage,
  },
  streaming: [
    sse({ choices: [{ index: 0, delta: { content: TURN.text } }] }),
    // `index` on the CHOICE, not the call. The call arrives whole, with no
    // index of its own — the shape that used to be dropped entirely.
    sse({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              { id: TURN.callId, type: 'function', function: { name: TURN.toolName, arguments: TURN.args }, extra_content: THOUGHT_SIGNATURE },
            ],
          },
        },
      ],
    }),
    sse({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
    sse({ choices: [], usage: TURN.usage }),
    'data: [DONE]\n',
  ],
};

const DIALECTS: readonly Dialect[] = [OPENAI, GEMINI];

// ─── Harness ─────────────────────────────────────────────────────────────────

function fakeJson(payload: unknown): Response {
  return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) } as unknown as Response;
}

function fakeStream(lines: readonly string[]): Response {
  const enc = new TextEncoder();
  async function* gen() {
    for (const l of lines) yield enc.encode(l);
  }
  return { ok: true, status: 200, body: gen() } as unknown as Response;
}

function clientFor(res: Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return res;
  }) as unknown as typeof fetch;
  const client = new HttpModelClient({
    baseUrl: 'http://local/v1',
    model: 'm1',
    fetchImpl,
    sleepImpl: vi.fn().mockResolvedValue(undefined),
  });
  return { client, calls };
}

const REQ: CompletionRequest = { messages: [{ role: 'user', content: 'read src/a.ts' }] };

/**
 * Everything a caller above the client may depend on, with the deliberately
 * provider-specific payload removed. `providerExtra` is opaque by design — it
 * is asserted separately, never compared across dialects.
 */
function normalise(res: ModelResponse) {
  return {
    content: res.content,
    finishReason: res.finishReason,
    usage: { promptTokens: res.usage.promptTokens, completionTokens: res.usage.completionTokens, totalTokens: res.usage.totalTokens },
    toolCalls: res.toolCalls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })),
  };
}

const EXPECTED = {
  content: TURN.text,
  finishReason: 'tool_calls',
  usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
  toolCalls: [{ id: TURN.callId, name: TURN.toolName, arguments: TURN.args }],
};

// ─── The differential properties ─────────────────────────────────────────────

describe.each(DIALECTS.map((d) => [d.name, d] as const))('dialect: %s', (_name, d) => {
  it('normalises the non-streaming turn to the canonical ModelResponse', async () => {
    const { client } = clientFor(fakeJson(d.nonStreaming));
    expect(normalise(await client.complete(REQ))).toEqual(EXPECTED);
  });

  it('normalises the streamed turn to the same canonical ModelResponse', async () => {
    const { client } = clientFor(fakeStream(d.streaming));
    expect(normalise(await streamComplete(client, REQ, () => {}))).toEqual(EXPECTED);
  });

  // Mode-invariance: a provider whose streaming path disagrees with its own
  // non-streaming path is exactly how bug (1) hid — the single-turn curl
  // passed while the streamed agent loop was broken.
  it('agrees with itself across streaming and non-streaming', async () => {
    const a = normalise(await clientFor(fakeJson(d.nonStreaming)).client.complete(REQ));
    const b = normalise(await streamComplete(clientFor(fakeStream(d.streaming)).client, REQ, () => {}));
    expect(a).toEqual(b);
  });

  it('surfaces the provider payload verbatim, or not at all', async () => {
    const { client } = clientFor(fakeJson(d.nonStreaming));
    const call = (await client.complete(REQ)).toolCalls[0];
    if (d.providerExtra === undefined) {
      expect('providerExtra' in call).toBe(false);
    } else {
      expect(call.providerExtra).toEqual(d.providerExtra);
    }
  });

  it('carries the provider payload through the streamed path too', async () => {
    const { client } = clientFor(fakeStream(d.streaming));
    const call = (await streamComplete(client, REQ, () => {})).toolCalls[0];
    if (d.providerExtra === undefined) expect(call.providerExtra).toBeUndefined();
    else expect(call.providerExtra).toEqual(d.providerExtra);
  });
});

// ─── Cross-dialect equivalence ───────────────────────────────────────────────

describe('cross-dialect equivalence', () => {
  it('every dialect produces an identical ModelResponse for the same turn', async () => {
    const results = await Promise.all(
      DIALECTS.map(async (d) => ({ name: d.name, res: normalise(await clientFor(fakeJson(d.nonStreaming)).client.complete(REQ)) })),
    );
    for (const r of results) expect({ name: r.name, res: r.res }).toEqual({ name: r.name, res: EXPECTED });
  });

  it('every dialect produces an identical ModelResponse when streamed', async () => {
    const results = await Promise.all(
      DIALECTS.map(async (d) => ({ name: d.name, res: normalise(await streamComplete(clientFor(fakeStream(d.streaming)).client, REQ, () => {})) })),
    );
    for (const r of results) expect({ name: r.name, res: r.res }).toEqual({ name: r.name, res: EXPECTED });
  });
});

// ─── Named regressions: the two defects of 2026-08-08 ────────────────────────

describe('regression — a streamed tool call without its own index is not dropped', () => {
  // The original failure: `if (typeof c.index !== 'number') return null`
  // discarded every Gemini tool call. The loop then saw an assistant turn with
  // no calls, did nothing, and stalled — no error, anywhere.
  it('assembles a call carrying no index at all', async () => {
    const { client } = clientFor(fakeStream(GEMINI.streaming));
    const res = await streamComplete(client, REQ, () => {});
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]).toMatchObject({ name: TURN.toolName, arguments: TURN.args });
  });

  it('keeps two indexless calls in the same chunk distinct, by array position', async () => {
    const lines = [
      sse({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { id: 'a', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
                { id: 'b', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.ts"}' } },
              ],
            },
          },
        ],
      }),
      sse({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
      'data: [DONE]\n',
    ];
    const { client } = clientFor(fakeStream(lines));
    const res = await streamComplete(client, REQ, () => {});
    // Position, not index, must keep these apart — collapsing them into one
    // call would silently drop half the agent's work.
    expect(res.toolCalls.map((c) => c.arguments)).toEqual(['{"path":"a.ts"}', '{"path":"b.ts"}']);
  });
});

describe('regression — thought_signature survives the full round trip', () => {
  // Gemini 3.x hard-rejects a later turn whose function call omits it, so a
  // payload that is merely *parsed* and not *echoed* still breaks the run on
  // the following turn.
  it('re-emits extra_content verbatim on the next request', async () => {
    const first = clientFor(fakeJson(GEMINI.nonStreaming));
    const res = await first.client.complete(REQ);

    const second = clientFor(fakeJson(OPENAI.nonStreaming));
    await second.client.complete({
      messages: [
        { role: 'user', content: 'read src/a.ts' },
        { role: 'assistant', content: res.content, toolCalls: res.toolCalls },
        { role: 'tool', toolCallId: TURN.callId, content: 'file contents' },
      ],
    });

    const body = JSON.parse(second.calls[0].init.body as string);
    expect(body.messages[1].tool_calls[0].extra_content).toEqual(THOUGHT_SIGNATURE);
  });

  it('omits extra_content entirely when the provider sent none', async () => {
    const first = clientFor(fakeJson(OPENAI.nonStreaming));
    const res = await first.client.complete(REQ);

    const second = clientFor(fakeJson(OPENAI.nonStreaming));
    await second.client.complete({
      messages: [{ role: 'assistant', content: res.content, toolCalls: res.toolCalls }],
    });

    const body = JSON.parse(second.calls[0].init.body as string);
    // Present-but-undefined would serialise away, but an explicit null or {}
    // would be a new field invented by us — and a strict provider rejects
    // unknown properties outright.
    expect('extra_content' in body.messages[0].tool_calls[0]).toBe(false);
  });
});

// ─── Shape disagreements that must NOT change the outcome ────────────────────

describe('tolerated shape differences', () => {
  it('accepts tool arguments sent as an object instead of a JSON string', async () => {
    const { client } = clientFor(
      fakeJson({
        choices: [
          {
            message: { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: { path: 'src/a.ts' } } }] },
            finish_reason: 'tool_calls',
          },
        ],
        usage: TURN.usage,
      }),
    );
    const res = await client.complete(REQ);
    // Normalised to a string either way, so the tool runner has one contract.
    expect(res.toolCalls[0].arguments).toBe('{"path":"src/a.ts"}');
  });

  it('synthesises a stable id when the provider omits one', async () => {
    const { client } = clientFor(
      fakeJson({
        choices: [
          {
            message: { content: '', tool_calls: [{ type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
            finish_reason: 'tool_calls',
          },
        ],
        usage: TURN.usage,
      }),
    );
    const res = await client.complete(REQ);
    // A tool result is correlated back by id; an empty one would orphan it.
    expect(res.toolCalls[0].id).toBeTruthy();
  });

  it('does not lose usage that arrives on a final chunk with no choices', async () => {
    const { client } = clientFor(fakeStream(GEMINI.streaming));
    const res = await streamComplete(client, REQ, () => {});
    expect(res.usage.totalTokens).toBe(120);
  });
});

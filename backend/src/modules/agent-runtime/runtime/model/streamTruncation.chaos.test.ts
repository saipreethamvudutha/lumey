/**
 * Phase 2.7 — chaos on the model client: truncated streams.
 *
 * A truncated stream is the nastiest transport failure because it does not look
 * like one. A 429 or a 500 announces itself; a stream that simply stops mid-way
 * yields *plausible partial output* — some text, maybe half a tool call — and
 * every layer above is free to mistake it for a complete answer.
 *
 * The programme's requirement for this phase is three-fold: **bounded retry, no
 * double-spend, and an honest final status.** The third is the one truncation
 * attacks, because the loop's decision to end a run is
 * `toolCalls.length === 0` — which a truncated stream satisfies by accident.
 *
 * Covered here, at both layers:
 *   - `HttpModelClient.stream` — the SSE wire: half lines, missing `[DONE]`,
 *     bodies that stop mid-JSON.
 *   - `streamComplete` — assembly: what the loop is handed when the bytes ran
 *     out, and how many requests that costs.
 */
import { describe, it, expect, vi } from 'vitest';
import { promises as fsp } from 'fs';
import os from 'os';
import path from 'path';
import { RunStatus, RunStepType } from '@prisma/client';
import { HttpModelClient } from './httpModelClient';
import { streamComplete } from './streamComplete';
import { LoopController, type RunRecorder } from '../loop/loopController';
import { ContextEngine } from '../context/contextEngine';
import { buildSystemPrompt, buildTaskMessage } from '../context/systemPrompt';
import { ToolRunner } from '../tools/toolRunner';
import { defaultTools } from '../tools/builtins';
import { WorktreeSandbox } from '../sandbox/worktreeSandbox';
import type { RunContext } from '../../runtimeAdapter';
import type { CompletionRequest, ModelClient, ModelResponse, ModelStreamChunk } from './types';

const REQ: CompletionRequest = { messages: [{ role: 'user', content: 'do the thing' }] };

const LOOP_CTX: RunContext = {
  runId: 'r-trunc',
  taskId: 't-trunc',
  agentId: 'a1',
  autonomyMode: 'EXECUTE',
  task: { title: 'Truncation chaos', description: null, acceptanceCriteria: [] },
};

function fakeStream(lines: readonly string[]): Response {
  const enc = new TextEncoder();
  async function* gen() {
    for (const l of lines) yield enc.encode(l);
  }
  return { ok: true, status: 200, body: gen() } as unknown as Response;
}

/** A stream that yields some chunks and then dies mid-body. */
function dyingStream(lines: readonly string[], err: Error): Response {
  const enc = new TextEncoder();
  async function* gen() {
    for (const l of lines) yield enc.encode(l);
    throw err;
  }
  return { ok: true, status: 200, body: gen() } as unknown as Response;
}

function client(res: Response) {
  const fetchImpl = (async () => res) as unknown as typeof fetch;
  return new HttpModelClient({
    baseUrl: 'http://local/v1',
    model: 'm1',
    fetchImpl,
    sleepImpl: vi.fn().mockResolvedValue(undefined),
  });
}

/** A model whose stream is scripted and whose buffered fallback is counted. */
function fakeModel(chunks: ModelStreamChunk[], opts: { failAfter?: number; complete?: () => Promise<ModelResponse> } = {}) {
  const completeSpy = vi.fn(
    opts.complete ??
      (async (): Promise<ModelResponse> => ({
        content: 'buffered fallback',
        toolCalls: [],
        finishReason: 'stop',
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        model: 'm1',
      })),
  );
  const model: ModelClient = {
    model: 'm1',
    complete: completeSpy,
    async *stream() {
      let i = 0;
      for (const c of chunks) {
        if (opts.failAfter !== undefined && i >= opts.failAfter) throw new Error('connection reset mid-stream');
        i++;
        yield c;
      }
      // Also throw once the script is exhausted — a connection that drops after
      // the last scripted chunk is still a mid-stream death, and without this
      // the generator returns cleanly and the failure never happens.
      if (opts.failAfter !== undefined && i >= opts.failAfter) throw new Error('connection reset mid-stream');
    },
  };
  return { model, completeSpy };
}

// ─── The wire: half-formed SSE ───────────────────────────────────────────────

describe('SSE truncation is tolerated without crashing', () => {
  it('survives a body that stops mid-JSON, keeping what did arrive', async () => {
    const c = client(
      fakeStream([
        'data: {"choices":[{"delta":{"content":"Hel"}}]}\n',
        'data: {"choices":[{"delta":{"content":"lo"}}]}\n',
        'data: {"choices":[{"delta":{"conte', // cut mid-object, no newline
      ]),
    );
    const chunks: ModelStreamChunk[] = [];
    for await (const ch of c.stream(REQ)) chunks.push(ch);
    expect(chunks.map((x) => x.delta).join('')).toBe('Hello');
  });

  it('survives a stream with no [DONE] terminator', async () => {
    const c = client(fakeStream(['data: {"choices":[{"delta":{"content":"partial"}}]}\n']));
    const chunks: ModelStreamChunk[] = [];
    for await (const ch of c.stream(REQ)) chunks.push(ch);
    expect(chunks.map((x) => x.delta).join('')).toBe('partial');
  });

  it('survives a final data line with no trailing newline', async () => {
    const c = client(fakeStream(['data: {"choices":[{"delta":{"content":"a"}}]}\n', 'data: {"choices":[{"delta":{"content":"b"}}]}']));
    const chunks: ModelStreamChunk[] = [];
    for await (const ch of c.stream(REQ)) chunks.push(ch);
    expect(chunks.map((x) => x.delta).join('')).toBe('ab');
  });

  // A body that errors mid-transfer is different from one that ends early: the
  // first is a known failure and must surface, the second is silent. Collapsing
  // them would turn a detectable transport error into a plausible short answer.
  it('propagates a body that errors mid-transfer rather than returning a short answer', async () => {
    const c = client(
      dyingStream(['data: {"choices":[{"delta":{"content":"partial"}}]}\n'], new Error('socket hang up')),
    );
    const seen: string[] = [];
    await expect(
      (async () => {
        for await (const ch of c.stream(REQ)) seen.push(ch.delta);
      })(),
    ).rejects.toThrow();
    expect(seen.join('')).toBe('partial'); // what did arrive was still delivered
  });

  it('ignores keep-alive and comment noise rather than treating it as content', async () => {
    const c = client(fakeStream([': ping\n', '\n', 'data: {"choices":[{"delta":{"content":"x"}}]}\n', ': ping\n']));
    const chunks: ModelStreamChunk[] = [];
    for await (const ch of c.stream(REQ)) chunks.push(ch);
    expect(chunks.map((x) => x.delta).join('')).toBe('x');
  });
});

// ─── Honest final status ─────────────────────────────────────────────────────

describe('a truncated stream must not claim it finished cleanly', () => {
  // The loop ends a run when a response carries no tool calls. A truncated
  // stream satisfies that by accident, so the ONE thing the record must not do
  // is also assert the model chose to stop. `unknown` is a supported
  // FinishReason precisely so this case can be told apart from a real stop.
  it('reports `unknown`, not `stop`, when no terminal chunk ever arrived', async () => {
    const { model } = fakeModel([{ delta: 'I will now ' }, { delta: 'read the file and' }]);
    const res = await streamComplete(model, REQ, () => {});
    expect(res.content).toBe('I will now read the file and');
    expect(res.finishReason).toBe('unknown');
  });

  it('still reports a real terminal reason when one did arrive', async () => {
    const { model } = fakeModel([{ delta: 'done' }, { delta: '', finishReason: 'stop' }]);
    expect((await streamComplete(model, REQ, () => {})).finishReason).toBe('stop');
  });

  it('preserves `length`, so the loop can still nudge a cut-off generation', async () => {
    const { model } = fakeModel([{ delta: 'partial' }, { delta: '', finishReason: 'length' }]);
    expect((await streamComplete(model, REQ, () => {})).finishReason).toBe('length');
  });
});

// ─── Truncated tool calls ────────────────────────────────────────────────────

describe('a half-arrived tool call is never handed over as if it were whole', () => {
  it('drops a fragment that never received an id and a name', async () => {
    const { model } = fakeModel([
      { delta: '', toolCallDeltas: [{ index: 0, argumentsDelta: '{"path":"a.ts"' }] }, // no id/name — stream died early
    ]);
    const res = await streamComplete(model, REQ, () => {});
    expect(res.toolCalls).toHaveLength(0);
  });

  it('passes truncated arguments through verbatim rather than repairing them', async () => {
    const { model } = fakeModel([
      { delta: '', toolCallDeltas: [{ index: 0, id: 'c1', name: 'write_file', argumentsDelta: '{"path":"a.ts","content":"hel' }] },
    ]);
    const res = await streamComplete(model, REQ, () => {});
    expect(res.toolCalls).toHaveLength(1);
    // Verbatim is the safe choice: the tool runner's JSON.parse then fails and
    // the error becomes data the agent can react to. Repairing it into
    // plausible JSON would execute a write the model never actually asked for.
    expect(res.toolCalls[0].arguments).toBe('{"path":"a.ts","content":"hel');
    expect(() => JSON.parse(res.toolCalls[0].arguments)).toThrow();
  });

  it('does not invent arguments for a call whose argument stream never started', async () => {
    const { model } = fakeModel([{ delta: '', toolCallDeltas: [{ index: 0, id: 'c1', name: 'list_dir' }] }]);
    const res = await streamComplete(model, REQ, () => {});
    // `{}` is the empty-argument case, which schema validation rejects for a
    // tool with required fields — a refusal, not a guess.
    expect(res.toolCalls[0].arguments).toBe('{}');
  });

  it('keeps completed calls when a later one is truncated', async () => {
    const { model } = fakeModel([
      { delta: '', toolCallDeltas: [{ index: 0, id: 'c1', name: 'read_file', argumentsDelta: '{"path":"a.ts"}' }] },
      { delta: '', toolCallDeltas: [{ index: 1, id: 'c2', name: 'read_file', argumentsDelta: '{"pa' }] },
    ]);
    const res = await streamComplete(model, REQ, () => {});
    expect(res.toolCalls.map((c) => c.id)).toEqual(['c1', 'c2']);
    expect(res.toolCalls[0].arguments).toBe('{"path":"a.ts"}');
  });
});

// ─── No double-spend ─────────────────────────────────────────────────────────

describe('bounded retry and no double-spend', () => {
  it('surfaces a mid-stream failure instead of silently re-billing a buffered call', async () => {
    const { model, completeSpy } = fakeModel([{ delta: 'partial work' }], { failAfter: 1 });
    await expect(streamComplete(model, REQ, () => {})).rejects.toThrow(/mid-stream/);
    // The tokens for the partial generation are already spent. Retrying
    // buffered here would pay for the same turn twice.
    expect(completeSpy).not.toHaveBeenCalled();
  });

  it('falls back exactly once when the stream dies before yielding anything', async () => {
    const { model, completeSpy } = fakeModel([{ delta: 'never reached' }], { failAfter: 0 });
    const res = await streamComplete(model, REQ, () => {});
    expect(res.content).toBe('buffered fallback');
    expect(completeSpy).toHaveBeenCalledTimes(1);
  });

  it('falls back exactly once on an empty stream (backend cannot stream)', async () => {
    const { model, completeSpy } = fakeModel([]);
    const res = await streamComplete(model, REQ, () => {});
    expect(res.content).toBe('buffered fallback');
    expect(completeSpy).toHaveBeenCalledTimes(1);
  });

  it('does not fall back once even a single chunk has arrived', async () => {
    const { model, completeSpy } = fakeModel([{ delta: 'x' }]);
    await streamComplete(model, REQ, () => {});
    expect(completeSpy).not.toHaveBeenCalled();
  });
});

// ─── Budget integrity under truncation ───────────────────────────────────────

// ─── What the reviewer is actually told ──────────────────────────────────────

describe('the run record distinguishes a truncated answer from a finished one', () => {
  // Streaming is ON by default in the native adapter, so this is the live path.
  // The loop ends a run on `toolCalls.length === 0`, which a truncated stream
  // satisfies by accident — so the trace has to carry the distinction the
  // tool-call count cannot.
  it('flags NOT VERIFIED when the concluding response had no terminal reason', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lumey-trunc-loop-'));
    const sandbox = WorktreeSandbox.forDir(dir, { owned: true });
    try {
      const truncating: ModelClient = {
        model: 'm1',
        async complete(): Promise<ModelResponse> {
          throw new Error('buffered path not used in this test');
        },
        async *stream() {
          yield { delta: 'I have started the work and' }; // …then the bytes stop
        },
      };
      const steps: { type: RunStepType; title: string }[] = [];
      const recorder: RunRecorder = {
        async step(i) {
          steps.push({ type: i.type, title: i.title });
        },
        async transition() {},
        async usage() {},
      };
      const tools = new ToolRunner(defaultTools());
      const outcome = await new LoopController({
        model: truncating,
        tools,
        context: new ContextEngine(buildSystemPrompt(tools.list()), { preamble: [buildTaskMessage(LOOP_CTX)], maxTokens: 50_000 }),
        sandbox,
        recorder,
        onAssistantDelta: () => {}, // selects the streaming path
      }).run();

      expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
      // The run still concludes — truncation does not block. It is simply not
      // allowed to be filed as a clean finish.
      expect(steps.some((s) => s.title.startsWith('NOT VERIFIED'))).toBe(true);
    } finally {
      await sandbox.dispose();
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('does not flag a run whose final response ended properly', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lumey-trunc-loop-ok-'));
    const sandbox = WorktreeSandbox.forDir(dir, { owned: true });
    try {
      const clean: ModelClient = {
        model: 'm1',
        async complete(): Promise<ModelResponse> {
          throw new Error('buffered path not used in this test');
        },
        async *stream() {
          yield { delta: 'All done, please review.' };
          yield { delta: '', finishReason: 'stop' as const };
        },
      };
      const steps: { type: RunStepType; title: string }[] = [];
      const recorder: RunRecorder = {
        async step(i) {
          steps.push({ type: i.type, title: i.title });
        },
        async transition() {},
        async usage() {},
      };
      const tools = new ToolRunner(defaultTools());
      await new LoopController({
        model: clean,
        tools,
        context: new ContextEngine(buildSystemPrompt(tools.list()), { preamble: [buildTaskMessage(LOOP_CTX)], maxTokens: 50_000 }),
        sandbox,
        recorder,
        onAssistantDelta: () => {},
      }).run();
      expect(steps.some((s) => s.title.startsWith('NOT VERIFIED'))).toBe(false);
    } finally {
      await sandbox.dispose();
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('truncation cannot evade the token ceiling', () => {
  it('estimates usage when the stream died before the usage chunk', async () => {
    const { model } = fakeModel([{ delta: 'a fairly long partial answer that was cut off mid-sentence and' }]);
    const res = await streamComplete(model, REQ, () => {});
    // Counting zero would make a provider that truncates look free, and a run
    // that keeps truncating would never reach its ceiling.
    expect(res.usage.totalTokens).toBeGreaterThan(0);
    expect(res.usage.promptTokens).toBeGreaterThan(0);
  });

  it('prefers reported usage over the estimate when it did arrive', async () => {
    const { model } = fakeModel([
      { delta: 'hi' },
      { delta: '', usage: { promptTokens: 111, completionTokens: 22, totalTokens: 133 } },
    ]);
    expect((await streamComplete(model, REQ, () => {})).usage.totalTokens).toBe(133);
  });
});

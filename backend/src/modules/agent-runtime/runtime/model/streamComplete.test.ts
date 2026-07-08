import { describe, it, expect, vi } from 'vitest';
import { streamComplete } from './streamComplete';
import type { CompletionRequest, ModelClient, ModelResponse, ModelStreamChunk } from './types';

function fakeModel(chunks: ModelStreamChunk[], opts: { complete?: () => Promise<ModelResponse>; throwAfter?: number } = {}): ModelClient {
  return {
    model: 'test-model',
    complete: opts.complete ?? (async () => ({ content: 'buffered', toolCalls: [], finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'test-model' })),
    async *stream() {
      let i = 0;
      for (const c of chunks) {
        if (opts.throwAfter != null && i === opts.throwAfter) throw new Error('mid-stream boom');
        i++;
        yield c;
      }
    },
  };
}

const req: CompletionRequest = { messages: [{ role: 'user', content: 'hi' }] };

describe('streamComplete', () => {
  it('assembles streamed text + fires onDelta for each slice', async () => {
    const deltas: string[] = [];
    const res = await streamComplete(
      fakeModel([{ delta: 'Hel' }, { delta: 'lo' }, { delta: '', finishReason: 'stop', usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 } }]),
      req,
      (d) => deltas.push(d),
    );
    expect(deltas).toEqual(['Hel', 'lo']);
    expect(res.content).toBe('Hello');
    expect(res.finishReason).toBe('stop');
    expect(res.usage.totalTokens).toBe(7);
  });

  it('assembles interleaved tool-call fragments into complete calls', async () => {
    const res = await streamComplete(
      fakeModel([
        { delta: '', toolCallDeltas: [{ index: 0, id: 'c1', name: 'read_file', argumentsDelta: '{"path":' }] },
        { delta: '', toolCallDeltas: [{ index: 0, argumentsDelta: '"a.ts"}' }] },
        { delta: '', finishReason: 'tool_calls' },
      ]),
      req,
      () => {},
    );
    expect(res.toolCalls).toEqual([{ id: 'c1', name: 'read_file', arguments: '{"path":"a.ts"}' }]);
    expect(res.finishReason).toBe('tool_calls');
  });

  it('estimates usage when the stream omits it (so budgets still bind)', async () => {
    const res = await streamComplete(fakeModel([{ delta: 'some output text' }, { delta: '', finishReason: 'stop' }]), req, () => {});
    expect(res.usage.totalTokens).toBeGreaterThan(0);
  });

  it('falls back to complete() when the stream yields nothing', async () => {
    const complete = vi.fn(async (): Promise<ModelResponse> => ({ content: 'buffered', toolCalls: [], finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'test-model' }));
    const res = await streamComplete(fakeModel([], { complete }), req, () => {});
    expect(complete).toHaveBeenCalledOnce();
    expect(res.content).toBe('buffered');
  });

  it('falls back to complete() when the stream throws before yielding', async () => {
    const complete = vi.fn(async (): Promise<ModelResponse> => ({ content: 'buffered', toolCalls: [], finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'test-model' }));
    const res = await streamComplete(fakeModel([{ delta: 'x' }], { complete, throwAfter: 0 }), req, () => {});
    expect(complete).toHaveBeenCalledOnce();
    expect(res.content).toBe('buffered');
  });

  it('surfaces a MID-stream failure (no silent double-spend)', async () => {
    await expect(
      streamComplete(fakeModel([{ delta: 'partial' }, { delta: 'x' }], { throwAfter: 1 }), req, () => {}),
    ).rejects.toThrow('mid-stream boom');
  });

  it('never lets a throwing onDelta sink fail the completion', async () => {
    const res = await streamComplete(fakeModel([{ delta: 'ok' }, { delta: '', finishReason: 'stop' }]), req, () => { throw new Error('sink broke'); });
    expect(res.content).toBe('ok');
  });
});

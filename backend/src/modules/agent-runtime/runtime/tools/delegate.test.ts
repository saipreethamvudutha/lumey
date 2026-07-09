import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { createDelegateTool } from './delegate';
import { ToolRunner } from './toolRunner';
import { defaultTools } from './builtins';
import { WorktreeSandbox } from '../sandbox/worktreeSandbox';
import type { ModelClient, ModelResponse, ModelToolCall } from '../model/types';
import type { ToolContext } from './types';

const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 5 };
const say = (content: string): ModelResponse => ({ content, toolCalls: [], finishReason: 'stop', usage, model: 'mock' });
const callTool = (id: string, name: string, args: string): ModelResponse => {
  const calls: ModelToolCall[] = [{ id, name, arguments: args }];
  return { content: '', toolCalls: calls, finishReason: 'tool_calls', usage, model: 'mock' };
};

/** A model that plays a fixed script (repeating the last response). */
class ScriptedModel implements ModelClient {
  readonly model = 'mock';
  private i = 0;
  constructor(private readonly script: ModelResponse[]) {}
  async complete(): Promise<ModelResponse> {
    return this.script[Math.min(this.i++, this.script.length - 1)];
  }
  // eslint-disable-next-line require-yield
  async *stream(): AsyncIterable<never> {
    throw new Error('unused');
  }
}

let dir: string;
let ctx: ToolContext;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-delegate-'));
  ctx = { sandbox: WorktreeSandbox.forDir(dir, { owned: true }) };
});
afterEach(async () => {
  await ctx.sandbox.dispose();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('delegate (multi-agent worker)', () => {
  it('runs a worker that operates on the SHARED workspace and reports back', async () => {
    const model = new ScriptedModel([
      callTool('w', 'write_file', '{"path":"sub.txt","content":"from worker"}'),
      say('Created sub.txt as requested.'),
    ]);
    const tool = createDelegateTool({ model, makeSubTools: () => new ToolRunner(defaultTools()) });

    const out = await tool.handler({ objective: 'create sub.txt' }, ctx);

    // the worker's edit landed in the lead's sandbox (coordination via filesystem)
    expect(await ctx.sandbox.readFile('sub.txt')).toBe('from worker');
    expect(out.content).toContain('Created sub.txt');
    expect((out.data as { status: string }).status).toBe('AWAITING_REVIEW');
  });

  it('gives workers no `delegate` tool (depth-1, no recursion)', () => {
    const model = new ScriptedModel([say('done')]);
    let captured: ToolRunner | undefined;
    const tool = createDelegateTool({
      model,
      makeSubTools: () => {
        captured = new ToolRunner(defaultTools());
        return captured;
      },
    });
    // building a worker toolset must never expose `delegate`
    return tool.handler({ objective: 'noop' }, ctx).then(() => {
      expect(captured?.has('delegate')).toBe(false);
      expect(captured?.has('open_pr')).toBe(false); // nor the finalize tools
      expect(captured?.has('read_file')).toBe(true); // but the coding tools, yes
    });
  });

  it('bounds the worker with a small step budget', async () => {
    // a worker that never stops calling a tool stops at the budget, not forever
    const model = new ScriptedModel([callTool('c', 'list_dir', '{}')]);
    const tool = createDelegateTool({ model, makeSubTools: () => new ToolRunner(defaultTools()), budget: { maxSteps: 3 } });
    const out = await tool.handler({ objective: 'loop forever' }, ctx);
    expect((out.data as { turns: number }).turns).toBe(3);
  });

  it('caps cumulative fanout: refuses (as data) past maxTotal sub-agents', async () => {
    const model = new ScriptedModel([say('done')]);
    const tool = createDelegateTool({ model, makeSubTools: () => new ToolRunner(defaultTools()), maxTotal: 2 });
    const a = await tool.handler({ objective: '1' }, ctx);
    const b = await tool.handler({ objective: '2' }, ctx);
    const c = await tool.handler({ objective: '3' }, ctx); // over the cap
    expect((a.data as { refused?: boolean }).refused).toBeUndefined();
    expect((b.data as { refused?: boolean }).refused).toBeUndefined();
    expect((c.data as { refused?: boolean; reason?: string }).refused).toBe(true);
    expect((c.data as { reason: string }).reason).toBe('max-total-subagents');
    expect(c.content).toContain('sub-agent limit');
  });

  it('caps concurrency: never runs more than maxConcurrent workers at once', async () => {
    // A model whose complete() blocks until released lets us observe in-flight count.
    let active = 0;
    let peak = 0;
    const gates: Array<() => void> = [];
    const model: ModelClient = {
      model: 'mock',
      async complete(): Promise<ModelResponse> {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise<void>((resolve) => gates.push(resolve));
        active -= 1;
        return say('done');
      },
      // eslint-disable-next-line require-yield
      async *stream(): AsyncIterable<never> { throw new Error('unused'); },
    };
    const tool = createDelegateTool({ model, makeSubTools: () => new ToolRunner(defaultTools()), maxConcurrent: 2, maxTotal: 10 });

    // Fire 5 delegate calls "in parallel" (as the loop's batch would).
    const runs = [1, 2, 3, 4, 5].map((n) => tool.handler({ objective: String(n) }, ctx));
    // Let the admitted ones reach complete().
    await new Promise((r) => setTimeout(r, 10));
    expect(active).toBe(2); // only 2 admitted despite 5 pending
    // Release gates progressively until all finish.
    while (gates.length) { gates.shift()!(); await new Promise((r) => setTimeout(r, 5)); }
    await Promise.all(runs);
    expect(peak).toBe(2); // concurrency never exceeded the cap
  });
});

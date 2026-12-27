/**
 * Phase 2.1 — property-based tests for budget accounting.
 *
 * The claims:
 *   > token totals are monotonic and never exceed the ceiling by more than one
 *   > turn's worth.
 *
 * Both matter commercially rather than cosmetically. A ceiling that can be
 * overshot by an unbounded amount is not a ceiling, and non-monotonic totals
 * would make cost-per-task — the metric Phase 1 exists to move — unreadable.
 *
 * The budget is checked *after* a turn completes, so one turn of overshoot is
 * by design: the loop cannot know a turn's cost before paying for it. The
 * property therefore pins the bound at exactly that, which is the difference
 * between a documented limitation and an unbounded leak.
 *
 * Driven through the real `LoopController` with a scripted model, because the
 * accumulation is inline in the loop — testing a reimplementation of the
 * arithmetic would prove nothing about the loop.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fc from 'fast-check';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { RunStatus, RunStepType } from '@prisma/client';
import { LoopController, type RunRecorder } from './loopController';
import { ContextEngine } from '../context/contextEngine';
import { buildSystemPrompt, buildTaskMessage } from '../context/systemPrompt';
import { ToolRunner } from '../tools/toolRunner';
import { defaultTools } from '../tools/builtins';
import type { ModelClient, ModelResponse, CompletionRequest } from '../model/types';
import type { RunContext } from '../../runtimeAdapter';
import type { Sandbox } from '../sandbox/sandbox';
import { WorktreeSandbox } from '../sandbox/worktreeSandbox';

const CTX: RunContext = {
  runId: 'r1',
  taskId: 't1',
  agentId: 'a1',
  autonomyMode: 'EXECUTE',
  task: { title: 'Budget property', description: null, acceptanceCriteria: [] },
};

/**
 * Plays a script of per-turn token costs, charging each turn as it goes.
 *
 * It ALWAYS emits a tool call. That is load-bearing, not incidental: a
 * content-only reply with `finishReason: 'stop'` is how an agent says "I'm
 * done", and the loop ends on it immediately. An earlier version of this file
 * did exactly that — every property ran a single turn, the budget never bound,
 * and five tests passed while proving nothing at all. Keeping the model
 * "working" is what forces the loop into the region where the ceiling and the
 * step cap are the only things that can stop it.
 */
class CostingModel implements ModelClient {
  readonly model = 'mock';
  readonly charged: number[] = [];
  private i = 0;
  constructor(private readonly costs: readonly number[]) {}
  async complete(_req: CompletionRequest): Promise<ModelResponse> {
    const total = this.costs[Math.min(this.i++, this.costs.length - 1)];
    this.charged.push(total);
    // Split across prompt/completion the way a provider would.
    const promptTokens = Math.floor(total / 2);
    return {
      content: '',
      toolCalls: [{ id: `c${this.i}`, name: 'list_dir', arguments: '{"path":"."}' }],
      finishReason: 'tool_calls',
      usage: { promptTokens, completionTokens: total - promptTokens, totalTokens: total },
      model: 'mock',
    };
  }
  // eslint-disable-next-line require-yield
  async *stream(): AsyncIterable<never> {
    throw new Error('not used');
  }
}

class Recorder implements RunRecorder {
  usageRecorded: { inputTokens: number; outputTokens: number; totalTokens: number } | null = null;
  async step(_i: { type: RunStepType; title: string; detail?: string }) {}
  async transition(_to: RunStatus, _o?: { summary?: string; error?: string }) {}
  async usage(u: { inputTokens: number; outputTokens: number; totalTokens: number }) {
    this.usageRecorded = u;
  }
}

let dir: string;
let sandbox: Sandbox;
let tools: ToolRunner;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-budget-prop-'));
  sandbox = WorktreeSandbox.forDir(dir, { owned: true });
  tools = new ToolRunner(defaultTools());
});
afterEach(async () => {
  await sandbox.dispose();
  await fs.rm(dir, { recursive: true, force: true });
});

async function runWith(costs: readonly number[], maxTokens: number, maxSteps: number) {
  const model = new CostingModel(costs);
  const recorder = new Recorder();
  const outcome = await new LoopController({
    model,
    tools,
    context: new ContextEngine(buildSystemPrompt(tools.list()), { preamble: [buildTaskMessage(CTX)], maxTokens: 100_000 }),
    sandbox,
    recorder,
    budget: { maxTokens, maxSteps },
  }).run();
  return { outcome, model, recorder };
}

// Costs are bounded well above zero so a run actually reaches its ceiling
// within the step cap — the interesting region is where the budget binds.
const costs = fc.array(fc.integer({ min: 1, max: 500 }), { minLength: 1, maxLength: 12 });

describe('budget accounting', () => {
  // Guards the trap this file already fell into: with a model that says "done"
  // on turn one, every property below still passes while exercising nothing.
  // If this fails, the properties are green for the wrong reason.
  it('the harness genuinely drives multi-turn runs', async () => {
    const { model } = await runWith([50, 50, 50, 50, 50], 1_000_000, 12);
    expect(model.charged.length).toBeGreaterThan(1);
  });

  it('never overshoots the ceiling by more than the single most expensive turn', async () => {
    await fc.assert(
      fc.asyncProperty(costs, fc.integer({ min: 50, max: 2000 }), async (cs, maxTokens) => {
        const { outcome, model } = await runWith(cs, maxTokens, 12);
        const worstTurn = Math.max(...model.charged, 0);
        // The check happens after a turn is paid for, so `maxTokens` may be
        // crossed — but only ever by one turn's worth.
        expect(outcome.tokensUsed).toBeLessThan(maxTokens + worstTurn + 1);
      }),
      { numRuns: 60 },
    );
  });

  it('reports exactly what the model charged — no drift, no double count', async () => {
    await fc.assert(
      fc.asyncProperty(costs, fc.integer({ min: 50, max: 2000 }), async (cs, maxTokens) => {
        const { outcome, model } = await runWith(cs, maxTokens, 12);
        const charged = model.charged.reduce((a, b) => a + b, 0);
        expect(outcome.tokensUsed).toBe(charged);
      }),
      { numRuns: 60 },
    );
  });

  it('keeps input + output equal to the total it reports', async () => {
    await fc.assert(
      fc.asyncProperty(costs, fc.integer({ min: 50, max: 2000 }), async (cs, maxTokens) => {
        const { recorder } = await runWith(cs, maxTokens, 12);
        const u = recorder.usageRecorded;
        if (!u) return;
        // A split that does not reconcile makes per-tier cost attribution wrong
        // even when the headline total looks right.
        expect(u.inputTokens + u.outputTokens).toBe(u.totalTokens);
      }),
      { numRuns: 60 },
    );
  });

  it('always terminates within the step cap, whatever the costs', async () => {
    await fc.assert(
      fc.asyncProperty(costs, fc.integer({ min: 1, max: 6 }), async (cs, maxSteps) => {
        const { outcome, model } = await runWith(cs, 1_000_000, maxSteps);
        // A budget that never binds must still be bounded by steps — otherwise
        // a talkative model runs forever.
        expect(model.charged.length).toBeLessThanOrEqual(maxSteps);
        expect(outcome.status).toBeDefined();
      }),
      { numRuns: 40 },
    );
  });

  it('reaches a terminal status rather than hanging when the ceiling binds', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 100, max: 400 }), async (cost) => {
        // Ceiling far below one turn: the very first turn must end the run.
        const { outcome, model } = await runWith([cost], 10, 12);
        expect(model.charged.length).toBe(1);
        expect([RunStatus.AWAITING_REVIEW, RunStatus.FAILED]).toContain(outcome.status);
      }),
      { numRuns: 40 },
    );
  });
});

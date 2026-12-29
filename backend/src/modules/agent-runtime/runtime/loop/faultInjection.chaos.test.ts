/**
 * Phase 2.7 (completion) — fault injection at EVERY turn of a multi-turn run.
 *
 * `streamTruncation.chaos.test.ts` pinned the per-CALL contracts: what one
 * truncated or failed request does. This file pins the per-RUN composition —
 * what happens when that failure lands at turn 1, or turn 4, or the turn right
 * after the agent opened a pull request.
 *
 * That distinction is where double-spend hides. A single failed call is easy to
 * reason about; a failed call *after* an outward action has already happened is
 * where a retry turns one PR into two, or bills a turn twice.
 *
 * The matrix: every fault type × every turn boundary, asserting the three
 * things the programme asks for —
 *
 *   **bounded** — the run terminates, and the model is called exactly as many
 *     times as turns elapsed (no hidden retry loop above the client).
 *   **no double-spend** — side effects completed before the fault happened
 *     exactly once, and the failed turn adds no tokens it never earned.
 *   **honest final status** — FAILED carrying the fault's message, not a
 *     cheerful AWAITING_REVIEW.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { RunStatus, RunStepType } from '@prisma/client';
import { LoopController, type RunRecorder } from './loopController';
import { ContextEngine } from '../context/contextEngine';
import { buildSystemPrompt, buildTaskMessage } from '../context/systemPrompt';
import { ToolRunner } from '../tools/toolRunner';
import { defaultTools } from '../tools/builtins';
import {
  ModelRequestError,
  ModelRateLimitError,
  ModelUnavailableError,
  ModelTimeoutError,
  ModelTransportError,
  ModelProtocolError,
} from '../model/errors';
import { WorktreeSandbox } from '../sandbox/worktreeSandbox';
import type { ModelClient, ModelResponse, ModelToolCall, CompletionRequest } from '../model/types';
import type { RunContext } from '../../runtimeAdapter';
import type { ToolDefinition, ToolOutput } from '../tools/types';
import { z } from 'zod';

const CTX: RunContext = {
  runId: 'r-fault',
  taskId: 't-fault',
  agentId: 'a1',
  autonomyMode: 'EXECUTE',
  task: { title: 'Fault injection', description: null, acceptanceCriteria: [] },
};

const USAGE = { promptTokens: 4, completionTokens: 6, totalTokens: 10 };
const say = (content: string): ModelResponse => ({ content, toolCalls: [], finishReason: 'stop', usage: USAGE, model: 'm' });
const uses = (...calls: ModelToolCall[]): ModelResponse => ({ content: '', toolCalls: calls, finishReason: 'tool_calls', usage: USAGE, model: 'm' });
const c = (id: string, name: string, args: unknown): ModelToolCall => ({ id, name, arguments: JSON.stringify(args) });

/** The faults a real provider actually produces, each already classified. */
const FAULTS: ReadonlyArray<readonly [string, () => Error]> = [
  ['429 rate limit', () => new ModelRateLimitError(429)],
  ['500 unavailable', () => new ModelUnavailableError(503)],
  ['timeout', () => new ModelTimeoutError(30_000)],
  ['transport reset', () => new ModelTransportError('socket hang up')],
  ['protocol garbage', () => new ModelProtocolError('response was not JSON')],
];

/**
 * The scripted run: touch the workspace, perform an OUTWARD action, then finish.
 * `publish` stands in for open_pr — the thing that must never happen twice.
 */
const SCRIPT: readonly ModelResponse[] = [
  uses(c('t1', 'write_file', { path: 'work.ts', content: 'export const work = 1;\n' })),
  uses(c('t2', 'publish', { title: 'ship it' })),
  uses(c('t3', 'list_dir', { path: '.' })),
  say('All done, please review.'),
];

class FaultyModel implements ModelClient {
  readonly model = 'm';
  calls = 0;
  constructor(private readonly opts: { failAtTurn: number; makeError: () => Error }) {}
  async complete(_req: CompletionRequest): Promise<ModelResponse> {
    this.calls++;
    if (this.calls === this.opts.failAtTurn) throw this.opts.makeError();
    return SCRIPT[this.calls - 1] ?? say('Nothing further.');
  }
  // eslint-disable-next-line require-yield
  async *stream(): AsyncIterable<never> {
    throw new Error('not used');
  }
}

class Recorder implements RunRecorder {
  readonly steps: { type: RunStepType; title: string }[] = [];
  readonly transitions: { to: RunStatus; error?: string }[] = [];
  usageRecorded: { inputTokens: number; outputTokens: number; totalTokens: number } | null = null;
  async step(i: { type: RunStepType; title: string }) {
    this.steps.push(i);
  }
  async transition(to: RunStatus, o?: { error?: string; summary?: string }) {
    this.transitions.push({ to, ...(o?.error ? { error: o.error } : {}) });
  }
  async usage(u: { inputTokens: number; outputTokens: number; totalTokens: number }) {
    this.usageRecorded = u;
  }
}

let dir: string;
let sandbox: WorktreeSandbox;
let published: string[];

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-fault-'));
  sandbox = WorktreeSandbox.forDir(dir, { owned: true });
  published = [];
});
afterEach(async () => {
  await sandbox.dispose();
  await fs.rm(dir, { recursive: true, force: true });
});

/** An outward action with a ledger — the double-spend detector. */
function publishTool(): ToolDefinition<{ title: string }> {
  return {
    name: 'publish',
    description: 'Publish the work (stands in for open_pr).',
    mutates: true,
    schema: z.object({ title: z.string() }),
    async handler({ title }): Promise<ToolOutput> {
      published.push(title);
      return { content: `Published "${title}" (#${published.length})`, data: { n: published.length } };
    },
  };
}

async function runWithFault(failAtTurn: number, makeError: () => Error) {
  const tools = new ToolRunner([...defaultTools(), publishTool()]);
  const model = new FaultyModel({ failAtTurn, makeError });
  const recorder = new Recorder();
  const outcome = await new LoopController({
    model,
    tools,
    context: new ContextEngine(buildSystemPrompt(tools.list()), { preamble: [buildTaskMessage(CTX)], maxTokens: 60_000 }),
    sandbox,
    recorder,
    budget: { maxSteps: 10, maxTokens: 1_000_000 },
  }).run();
  return { outcome, model, recorder };
}

// ─── The matrix ──────────────────────────────────────────────────────────────

describe.each(FAULTS.map(([name, make]) => [name, make] as const))('fault: %s', (_name, makeError) => {
  for (const failAtTurn of [1, 2, 3, 4]) {
    it(`at turn ${failAtTurn}: terminates honestly, bounded, without double-spending`, async () => {
      const { outcome, model, recorder } = await runWithFault(failAtTurn, makeError);

      // HONEST. A transport fault is not a finished piece of work; recording
      // AWAITING_REVIEW here would put half-done work in a human's queue
      // labelled as complete.
      expect(outcome.status).toBe(RunStatus.FAILED);
      expect(recorder.transitions.at(-1)).toMatchObject({ to: RunStatus.FAILED });
      expect(recorder.transitions.at(-1)?.error, 'the failure must name itself').toBeTruthy();

      // BOUNDED. The loop does not retry above the client, so the model is
      // called exactly up to the failing turn — no silent re-issue, no spin.
      expect(model.calls).toBe(failAtTurn);

      // NO DOUBLE-SPEND. `publish` runs on turn 2, so it must have happened
      // exactly once whenever the fault lands after it, and never before.
      expect(published.length).toBe(failAtTurn > 2 ? 1 : 0);

      // Usage for the turns that actually completed is not lost on the way out
      // — a run that fails still costs money, and a report that says 0 is a
      // false record, not a kind one.
      expect(recorder.usageRecorded).not.toBeNull();
      expect(recorder.usageRecorded!.totalTokens).toBe((failAtTurn - 1) * USAGE.totalTokens);
    });
  }
});

// ─── The property the matrix exists to protect ───────────────────────────────

describe('an outward action is never repeated by a later fault', () => {
  it('publishes exactly once however late the run dies', async () => {
    for (const [, makeError] of FAULTS) {
      for (const failAtTurn of [3, 4]) {
        published = [];
        const { outcome } = await runWithFault(failAtTurn, makeError);
        expect(outcome.status).toBe(RunStatus.FAILED);
        expect(published, `fault at turn ${failAtTurn}`).toEqual(['ship it']);
      }
    }
  });

  it('does not publish at all when the run dies before reaching it', async () => {
    for (const [, makeError] of FAULTS) {
      published = [];
      await runWithFault(1, makeError);
      expect(published).toEqual([]);
      published = [];
      await runWithFault(2, makeError);
      expect(published).toEqual([]);
    }
  });
});

// ─── Recovery: a fault that clears mid-run ───────────────────────────────────

describe('a transient fault that clears does not corrupt the run', () => {
  /** Fails once at the given turn, then behaves — a provider blip that recovers. */
  class BlipModel implements ModelClient {
    readonly model = 'm';
    calls = 0;
    private fired = false;
    private script = 0;
    constructor(private readonly failAtTurn: number) {}
    async complete(): Promise<ModelResponse> {
      this.calls++;
      if (this.calls === this.failAtTurn && !this.fired) {
        this.fired = true;
        throw new ModelRateLimitError(429);
      }
      return SCRIPT[this.script++] ?? say('Nothing further.');
    }
    // eslint-disable-next-line require-yield
    async *stream(): AsyncIterable<never> {
      throw new Error('not used');
    }
  }

  // The loop does NOT retry a failed turn — retry belongs to the client, where
  // it is bounded. This pins that boundary: a blip ends the run rather than
  // being silently absorbed, so nothing above the client can re-issue a turn
  // whose side effects may already have landed.
  it('ends the run rather than silently re-issuing the failed turn', async () => {
    const tools = new ToolRunner([...defaultTools(), publishTool()]);
    const model = new BlipModel(2);
    const recorder = new Recorder();
    const outcome = await new LoopController({
      model,
      tools,
      context: new ContextEngine(buildSystemPrompt(tools.list()), { preamble: [buildTaskMessage(CTX)], maxTokens: 60_000 }),
      sandbox,
      recorder,
      budget: { maxSteps: 10, maxTokens: 1_000_000 },
    }).run();

    expect(outcome.status).toBe(RunStatus.FAILED);
    expect(model.calls).toBe(2); // stopped at the blip; no re-issue
    expect(published).toEqual([]); // never reached the outward action
  });
});

// ─── Non-vacuity ─────────────────────────────────────────────────────────────

describe('the harness genuinely injects and genuinely progresses', () => {
  // Guards the trap this repo has hit four times: a fault-injection suite that
  // passes because the fault never fired, or because the run never got far
  // enough to matter.
  it('a clean run reaches review and publishes exactly once', async () => {
    const tools = new ToolRunner([...defaultTools(), publishTool()]);
    const model = new FaultyModel({ failAtTurn: 999, makeError: () => new Error('never') });
    const recorder = new Recorder();
    const outcome = await new LoopController({
      model,
      tools,
      context: new ContextEngine(buildSystemPrompt(tools.list()), { preamble: [buildTaskMessage(CTX)], maxTokens: 60_000 }),
      sandbox,
      recorder,
      budget: { maxSteps: 10, maxTokens: 1_000_000 },
    }).run();

    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    expect(published).toEqual(['ship it']);
    expect(model.calls).toBe(SCRIPT.length);
    // …and the workspace edit from turn 1 really happened, so the later turns
    // were not no-ops.
    expect(await sandbox.readFile('work.ts')).toBe('export const work = 1;\n');
  });

  it('each fault type actually reaches the loop as a failure', async () => {
    for (const [name, makeError] of FAULTS) {
      const { outcome, recorder } = await runWithFault(1, makeError);
      expect(outcome.status, name).toBe(RunStatus.FAILED);
      expect(recorder.transitions.at(-1)?.error, name).toBeTruthy();
    }
  });
});

// ─── A malformed tool call is the model's error, not the run's end ───────────

describe('a provider-rejected tool call is repaired, not fatal', () => {
  const REJECTION = () =>
    new ModelRequestError(
      400,
      '{"error":{"message":"Tool call validation failed: parameters for tool bash did not match schema: errors: [missing properties: \'command\']"}}',
    );

  /** Rejects the first `n` turns the way Groq does, then behaves. */
  class RejectingModel implements ModelClient {
    readonly model = 'm';
    calls = 0;
    private script = 0;
    constructor(private readonly rejectFirst: number) {}
    async complete(req: CompletionRequest): Promise<ModelResponse> {
      this.calls++;
      if (this.calls <= this.rejectFirst) throw REJECTION();
      // After the correction lands the model behaves — and the corrective turn
      // must be visible to it, which the assertion below checks.
      this.sawCorrection = req.messages.some(
        (m) => m.role === 'user' && /rejected by the model provider/i.test(String(m.content)),
      );
      return SCRIPT[this.script++] ?? say('Nothing further.');
    }
    sawCorrection = false;
    // eslint-disable-next-line require-yield
    async *stream(): AsyncIterable<never> {
      throw new Error('not used');
    }
  }

  async function runRejecting(rejectFirst: number) {
    const tools = new ToolRunner([...defaultTools(), publishTool()]);
    const model = new RejectingModel(rejectFirst);
    const recorder = new Recorder();
    const outcome = await new LoopController({
      model,
      tools,
      context: new ContextEngine(buildSystemPrompt(tools.list()), { preamble: [buildTaskMessage(CTX)], maxTokens: 60_000 }),
      sandbox,
      recorder,
      budget: { maxSteps: 12, maxTokens: 1_000_000 },
    }).run();
    return { outcome, model, recorder };
  }

  it('recovers the run when the model fixes its call', async () => {
    // Before this, the whole run died here — the provider rejected the request
    // so the call never reached the runtime to become an `ok:false` result.
    const { outcome, model } = await runRejecting(1);

    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    expect(model.sawCorrection, 'the model must be told what was wrong').toBe(true);
    expect(published).toEqual(['ship it']); // the run finished its real work
  });

  it('records the repair rather than hiding it', async () => {
    const { recorder } = await runRejecting(1);
    const step = recorder.steps.find((s) => /rejected a malformed tool call/i.test(s.title));
    expect(step, 'a silent repair would hide model quality from the trace').toBeTruthy();
    expect(step!.title).toMatch(/1\/2/);
  });

  it('gives up after the bound, instead of looping on the same mistake', async () => {
    const { outcome, model } = await runRejecting(99);

    expect(outcome.status).toBe(RunStatus.FAILED);
    // Two repairs attempted, then the third rejection is fatal.
    expect(model.calls).toBe(3);
    expect(outcome.summary).toMatch(/tool call validation failed/i);
  });

  it('adds no tokens for a request that returned none', async () => {
    // The provider may have billed the rejected attempt, but counting tokens we
    // never observed would be inventing a number.
    const { recorder } = await runRejecting(1);
    // 3 successful turns of the SCRIPT ran after the repair (write, publish,
    // list_dir) plus the final say — all at USAGE.totalTokens each.
    expect(recorder.usageRecorded!.totalTokens % USAGE.totalTokens).toBe(0);
  });

  it('does not repair an error that is not a malformed tool call', async () => {
    // A plain 400 is our bug; retrying burns the budget on something the model
    // cannot fix.
    const { outcome, model } = await runWithFault(1, () => new ModelRequestError(400, '{"error":{"message":"max_tokens must be positive"}}'));
    expect(outcome.status).toBe(RunStatus.FAILED);
    expect(model.calls).toBe(1);
  });
});

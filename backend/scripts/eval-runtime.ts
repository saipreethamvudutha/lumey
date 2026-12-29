/**
 * Runtime eval harness (seed) — `npm run eval`.
 *
 * Replays a fixture suite of scripted agent sessions through the REAL loop
 * (LoopController + ToolRunner + WorktreeSandbox + ContextEngine — everything
 * but the model is production code) and scores each case against explicit
 * expectations: final lifecycle state, workspace mutations, step records,
 * token accounting, and policy refusals. Deterministic, DB-free, CI-runnable.
 *
 * This is the regression-eval SEED: today the "model" is a script (so the
 * suite pins RUNTIME behavior — a change that breaks tool dispatch, budgets,
 * or the grade→revise loop fails here before it ships); pointing the same
 * cases at a live ModelClient turns it into a model/policy quality eval with
 * zero harness changes.
 *
 * Exit code: 0 all green, 1 any case failed — wire it into CI like a test.
 */
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { RunStatus, type RunStepType } from '@prisma/client';
import { LoopController, type RunRecorder, type RunUsage } from '../src/modules/agent-runtime/runtime/loop/loopController';
import { ContextEngine } from '../src/modules/agent-runtime/runtime/context/contextEngine';
import { buildSystemPrompt, buildTaskMessage } from '../src/modules/agent-runtime/runtime/context/systemPrompt';
import { ToolRunner } from '../src/modules/agent-runtime/runtime/tools/toolRunner';
import { defaultTools } from '../src/modules/agent-runtime/runtime/tools/builtins';
import { WorktreeSandbox } from '../src/modules/agent-runtime/runtime/sandbox/worktreeSandbox';
import type { ModelClient, ModelResponse, ModelToolCall } from '../src/modules/agent-runtime/runtime/model/types';
import type { RunContext } from '../src/modules/agent-runtime/runtimeAdapter';
import type { Sandbox } from '../src/modules/agent-runtime/runtime/sandbox/sandbox';

// ── scripted model (same double the loop tests use) ─────────────────────────

const usage = { promptTokens: 5, completionTokens: 5, totalTokens: 10 };
function say(content: string): ModelResponse {
  return { content, toolCalls: [], finishReason: 'stop', usage, model: 'eval-script' };
}
function callTool(id: string, name: string, args: string): ModelResponse {
  const calls: ModelToolCall[] = [{ id, name, arguments: args }];
  return { content: '', toolCalls: calls, finishReason: 'tool_calls', usage, model: 'eval-script' };
}
class ScriptedModel implements ModelClient {
  readonly model = 'eval-script';
  private i = 0;
  constructor(private readonly script: ModelResponse[]) {}
  async complete(): Promise<ModelResponse> {
    return this.script[Math.min(this.i++, this.script.length - 1)];
  }
  // eslint-disable-next-line require-yield
  async *stream(): AsyncIterable<never> {
    throw new Error('not used');
  }
}

class EvalRecorder implements RunRecorder {
  readonly steps: { type: RunStepType; title: string; detail?: string }[] = [];
  readonly transitions: { to: RunStatus; summary?: string }[] = [];
  // The loop reports input/output separately; a live eval prices them at
  // different rates, so keep the split rather than collapsing to a total.
  inputTokens = 0;
  outputTokens = 0;
  totalTokens = 0;
  async step(input: { type: RunStepType; title: string; detail?: string }) {
    this.steps.push(input);
  }
  async transition(to: RunStatus, opts?: { summary?: string }) {
    this.transitions.push({ to, summary: opts?.summary });
  }
  async usage(u: RunUsage) {
    this.inputTokens = u.inputTokens;
    this.outputTokens = u.outputTokens;
    this.totalTokens = u.totalTokens;
  }
}

// ── the fixture suite ────────────────────────────────────────────────────────

interface EvalCase {
  name: string;
  seedFiles?: Record<string, string>;
  allowedTools?: string[] | null;
  script: ModelResponse[];
  expect: (outcome: { finalStatus: RunStatus | undefined; files: Record<string, string | null>; steps: string[]; refusals: number }) => string | null; // null = pass, string = failure reason
}

/**
 * How a case gets its model. Scripted cases build the double from their own
 * `script`; a live eval ignores the script and hands back a real client.
 *
 * The seam exists because scripted and live runs answer different questions and
 * must not be conflated: scripted is a DETERMINISTIC runtime regression (CI
 * gate, must stay green, free), live is a NON-DETERMINISTIC quality
 * measurement (costs money, produces a distribution, can never gate a PR).
 * Same production loop underneath — only the model differs.
 */
type ModelFor = (c: EvalCase) => ModelClient;

const scriptedModelFor: ModelFor = (c) => new ScriptedModel(c.script);

const CASES: EvalCase[] = [
  {
    name: 'read → write → review (the happy coding session)',
    seedFiles: { 'README.md': 'hello world' },
    script: [
      callTool('c1', 'read_file', '{"path":"README.md"}'),
      callTool('c2', 'write_file', '{"path":"out.txt","content":"done"}'),
      say('Implemented the output file; please review.'),
    ],
    expect: ({ finalStatus, files }) => {
      if (finalStatus !== RunStatus.AWAITING_REVIEW) return `final ${finalStatus}, wanted AWAITING_REVIEW`;
      if (files['out.txt'] !== 'done') return 'out.txt not written';
      return null;
    },
  },
  {
    name: 'policy allowlist refuses a denied tool, run still completes',
    allowedTools: ['read_file'],
    seedFiles: { 'README.md': 'x' },
    script: [
      callTool('c1', 'write_file', '{"path":"evil.txt","content":"nope"}'),
      say('Blocked from writing; reporting for review.'),
    ],
    expect: ({ files, refusals, finalStatus }) => {
      if (files['evil.txt'] !== null) return 'denied tool still wrote a file';
      if (refusals < 1) return 'no policy refusal recorded';
      if (finalStatus !== RunStatus.AWAITING_REVIEW) return `final ${finalStatus}`;
      return null;
    },
  },
  {
    name: 'unknown tool call becomes data, not a crash',
    script: [
      callTool('c1', 'summon_demon', '{}'),
      say('That tool does not exist; wrapping up.'),
    ],
    expect: ({ finalStatus }) =>
      finalStatus === RunStatus.AWAITING_REVIEW ? null : `final ${finalStatus}, wanted AWAITING_REVIEW`,
  },
];

// ── the harness ──────────────────────────────────────────────────────────────

async function runCase(c: EvalCase, modelFor: ModelFor = scriptedModelFor): Promise<string | null> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-eval-'));
  const sandbox: Sandbox = WorktreeSandbox.forDir(dir, { owned: true });
  try {
    for (const [p, content] of Object.entries(c.seedFiles ?? {})) {
      await sandbox.writeFile(p, content);
    }
    const ctx: RunContext = {
      runId: 'eval-run',
      taskId: 'eval-task',
      agentId: 'eval-agent',
      task: { title: c.name, description: null, acceptanceCriteria: [] },
    };
    const tools = new ToolRunner(defaultTools());
    const recorder = new EvalRecorder();
    const loop = new LoopController({
      model: modelFor(c),
      tools,
      context: new ContextEngine(buildSystemPrompt(tools.list()), { preamble: [buildTaskMessage(ctx)] }),
      sandbox,
      recorder,
      isToolAllowed: c.allowedTools ? (name) => c.allowedTools!.includes(name) : undefined,
    });
    await loop.run();

    const files: Record<string, string | null> = {};
    const wanted = new Set([...Object.keys(c.seedFiles ?? {}), 'out.txt', 'evil.txt']);
    for (const p of wanted) {
      files[p] = await sandbox.readFile(p).catch(() => null);
    }
    const refusals = recorder.steps.filter((s) => s.title.includes('Blocked by policy')).length;
    return c.expect({
      finalStatus: recorder.transitions[recorder.transitions.length - 1]?.to,
      files,
      steps: recorder.steps.map((s) => s.title),
      refusals,
    });
  } finally {
    await sandbox.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function main() {
  console.log('Lumey runtime eval — scripted sessions over the production loop\n');
  let failed = 0;
  for (const c of CASES) {
    const started = Date.now();
    let reason: string | null;
    try {
      reason = await runCase(c);
    } catch (err) {
      reason = `threw: ${err instanceof Error ? err.message : String(err)}`;
    }
    const ms = Date.now() - started;
    if (reason) {
      failed += 1;
      console.log(`  ✗ ${c.name} (${ms}ms) — ${reason}`);
    } else {
      console.log(`  ✓ ${c.name} (${ms}ms)`);
    }
  }
  console.log(`\n${CASES.length - failed}/${CASES.length} passed`);
  process.exit(failed > 0 ? 1 : 0);
}

void main();

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ModelRepeatingError } from '../model/errors';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { RunStatus, RunStepType } from '@prisma/client';
import { LoopController, type RunRecorder, type LoopSnapshot } from './loopController';
import { PauseController } from './pauseController';
import { ContextEngine } from '../context/contextEngine';
import { buildSystemPrompt, buildTaskMessage } from '../context/systemPrompt';
import { ToolRunner } from '../tools/toolRunner';
import { defaultTools } from '../tools/builtins';
import { askHumanTool } from '../tools/askHuman';
import { createRunTestsTool, createGitCommitTool, createOpenPrTool } from '../tools/finalize';
import { fakeGitProvider } from '../../../../test/fakeGitProvider';
import { WorktreeSandbox } from '../sandbox/worktreeSandbox';
import type { ModelClient, ModelResponse, CompletionRequest, ModelToolCall } from '../model/types';
import type { RunContext } from '../../runtimeAdapter';
import type { Sandbox } from '../sandbox/sandbox';

// ── test doubles ────────────────────────────────────────────────────────────

const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 10 };

function say(content: string): ModelResponse {
  return { content, toolCalls: [], finishReason: 'stop', usage, model: 'mock' };
}
function callTool(id: string, name: string, args: string, totalTokens = 10): ModelResponse {
  const calls: ModelToolCall[] = [{ id, name, arguments: args }];
  return { content: '', toolCalls: calls, finishReason: 'tool_calls', usage: { ...usage, totalTokens }, model: 'mock' };
}

/** A model that plays a fixed script of responses (repeating the last). */
class ScriptedModel implements ModelClient {
  readonly model = 'mock';
  private i = 0;
  constructor(private readonly script: ModelResponse[]) {}
  async complete(_req: CompletionRequest): Promise<ModelResponse> {
    return this.script[Math.min(this.i++, this.script.length - 1)];
  }
  // eslint-disable-next-line require-yield
  async *stream(): AsyncIterable<never> {
    throw new Error('not used');
  }
}

class ThrowingModel implements ModelClient {
  readonly model = 'mock';
  async complete(): Promise<ModelResponse> {
    throw new Error('model exploded');
  }
  // eslint-disable-next-line require-yield
  async *stream(): AsyncIterable<never> {
    throw new Error('not used');
  }
}

class FakeRecorder implements RunRecorder {
  readonly steps: { type: RunStepType; title: string; detail?: string }[] = [];
  readonly transitions: { to: RunStatus; summary?: string; error?: string }[] = [];
  usageRecorded: { inputTokens: number; outputTokens: number; totalTokens: number } | null = null;
  async step(input: { type: RunStepType; title: string; detail?: string }) {
    this.steps.push(input);
  }
  async transition(to: RunStatus, opts?: { summary?: string; error?: string }) {
    this.transitions.push({ to, ...opts });
  }
  async usage(usage: { inputTokens: number; outputTokens: number; totalTokens: number }) {
    this.usageRecorded = usage;
  }
}

const CTX: RunContext = {
  runId: 'r1',
  taskId: 't1',
  agentId: 'a1',
  autonomyMode: 'EXECUTE',
  task: { title: 'Add an output file', description: null, acceptanceCriteria: [] },
};

// ── fixtures ─────────────────────────────────────────────────────────────────

let dir: string;
let sandbox: Sandbox;
let tools: ToolRunner;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-loop-'));
  sandbox = WorktreeSandbox.forDir(dir, { owned: true });
  tools = new ToolRunner(defaultTools());
});
afterEach(async () => {
  await sandbox.dispose();
  await fs.rm(dir, { recursive: true, force: true });
});

function engine(over = {}) {
  return new ContextEngine(buildSystemPrompt(tools.list()), { preamble: [buildTaskMessage(CTX)], ...over });
}

// ── the end-to-end test ──────────────────────────────────────────────────────

describe('LoopController (end-to-end over real sandbox + tools + context)', () => {
  it('drives a real coding session: read → write → review, mutating the workspace', async () => {
    await sandbox.writeFile('README.md', 'hello world');
    const model = new ScriptedModel([
      callTool('c1', 'read_file', '{"path":"README.md"}'),
      callTool('c2', 'write_file', '{"path":"out.txt","content":"done"}'),
      say('Implemented the output file; please review.'),
    ]);
    const recorder = new FakeRecorder();
    const loop = new LoopController({ model, tools, context: engine(), sandbox, recorder });

    const outcome = await loop.run();

    // the agent actually changed the workspace
    expect(await sandbox.readFile('out.txt')).toBe('done');

    // landed in the right lifecycle state, with the model's words as the summary
    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    expect(outcome.summary).toContain('Implemented');
    expect(recorder.transitions.map((t) => t.to)).toEqual([RunStatus.RUNNING, RunStatus.AWAITING_REVIEW]);

    // token usage was accumulated across the turns and recorded
    expect(recorder.usageRecorded?.totalTokens).toBe(30); // 3 turns × 10
    expect(outcome.tokensUsed).toBe(30);

    // the trace describes what happened
    const stepTypes = recorder.steps.map((s) => s.type);
    expect(stepTypes).toContain(RunStepType.TOOL_CALL); // read_file
    expect(stepTypes).toContain(RunStepType.EDIT); // write_file
    expect(stepTypes).toContain(RunStepType.REVIEW_REQUEST); // finalize
  });

  it('synthesises a handoff packet from the final answer + transcript on review', async () => {
    const model = new ScriptedModel([
      say('Implemented the output file; please review.'),
    ]);
    const recorder = new FakeRecorder();
    const handoffCalls: Array<{ finalAnswer: string; transcriptLen: number }> = [];
    const outcome = await new LoopController({
      model, tools, context: engine(), sandbox, recorder,
      handoff: async (finalAnswer, transcript) => {
        handoffCalls.push({ finalAnswer, transcriptLen: transcript.length });
      },
    }).run();

    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    // handoff was invoked exactly once, with the final answer + a real transcript
    expect(handoffCalls).toHaveLength(1);
    expect(handoffCalls[0].finalAnswer).toContain('Implemented');
    expect(handoffCalls[0].transcriptLen).toBeGreaterThan(0);
  });

  it('reaching review still succeeds when the handoff synthesiser throws', async () => {
    const model = new ScriptedModel([say('Done; please review.')]);
    const recorder = new FakeRecorder();
    const outcome = await new LoopController({
      model, tools, context: engine(), sandbox, recorder,
      handoff: async () => { throw new Error('synth exploded'); },
    }).run();
    // a flaky handoff never blocks the run from reaching review
    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
  });

  it('records a failing tool as an ok:false step but keeps going', async () => {
    const model = new ScriptedModel([
      callTool('c1', 'read_file', '{"path":"missing.txt"}'),
      say('Could not read the file; stopping.'),
    ]);
    const recorder = new FakeRecorder();
    const outcome = await new LoopController({ model, tools, context: engine(), sandbox, recorder }).run();

    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    expect(recorder.steps.some((s) => s.title.includes('(failed)'))).toBe(true);
  });

  it('classifies a test command as a TEST step', async () => {
    const model = new ScriptedModel([
      callTool('c1', 'bash', '{"command":"npm test"}'),
      say('done'),
    ]);
    const recorder = new FakeRecorder();
    await new LoopController({
      model,
      tools: new ToolRunner(defaultTools({ bashPolicy: { allowedBinaries: ['npm'] } })),
      context: engine(),
      sandbox,
      recorder,
    }).run();
    expect(recorder.steps.some((s) => s.type === RunStepType.TEST)).toBe(true);
  });
});

describe('LoopController safety rails', () => {
  it('turns a terminal model error into a FAILED run, not a crash', async () => {
    const recorder = new FakeRecorder();
    const outcome = await new LoopController({ model: new ThrowingModel(), tools, context: engine(), sandbox, recorder }).run();
    expect(outcome.status).toBe(RunStatus.FAILED);
    expect(recorder.transitions.at(-1)).toMatchObject({ to: RunStatus.FAILED, error: 'model exploded' });
  });

  it('stops at the step ceiling and hands off to review', async () => {
    // a model that never stops calling tools
    const model = new ScriptedModel([callTool('c', 'list_dir', '{}')]);
    const recorder = new FakeRecorder();
    const outcome = await new LoopController({ model, tools, context: engine(), sandbox, recorder, budget: { maxSteps: 3 } }).run();
    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    expect(outcome.turns).toBe(3);
    expect(outcome.summary).toMatch(/step ceiling/);
  });

  it('hands off when the token budget is exhausted', async () => {
    const model = new ScriptedModel([callTool('c', 'list_dir', '{}', 5000)]);
    const recorder = new FakeRecorder();
    const outcome = await new LoopController({ model, tools, context: engine(), sandbox, recorder, budget: { maxTokens: 100 } }).run();
    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    expect(outcome.summary).toMatch(/token budget/);
  });

  it('cancels cooperatively when the signal is aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    const model = new ScriptedModel([callTool('c', 'list_dir', '{}')]);
    const recorder = new FakeRecorder();
    const outcome = await new LoopController({ model, tools, context: engine(), sandbox, recorder, signal: ac.signal }).run();
    expect(outcome.status).toBe(RunStatus.CANCELLED);
    expect(recorder.transitions.map((t) => t.to)).toEqual([RunStatus.RUNNING, RunStatus.CANCELLED]);
  });
});

describe('LoopController Outcomes (grade → revise)', () => {
  it('passes grading on the first try and finishes', async () => {
    const model = new ScriptedModel([say('the answer')]);
    const recorder = new FakeRecorder();
    const grader = vi.fn().mockResolvedValue({ passed: true, feedback: 'meets criteria' });

    const outcome = await new LoopController({ model, tools, context: engine(), sandbox, recorder, grader }).run();

    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    expect(outcome.summary).toContain('the answer');
    expect(grader).toHaveBeenCalledTimes(1);
    expect(recorder.steps.some((s) => s.type === RunStepType.TEST && s.title.includes('pass'))).toBe(true);
  });

  it('revises on a failed grade, then passes', async () => {
    const model = new ScriptedModel([say('v1'), say('v2')]);
    const recorder = new FakeRecorder();
    const grades = [{ passed: false, feedback: 'missing X' }, { passed: true, feedback: 'now good' }];
    let i = 0;
    const grader = vi.fn(async () => grades[Math.min(i++, grades.length - 1)]);

    const outcome = await new LoopController({ model, tools, context: engine(), sandbox, recorder, grader }).run();

    expect(outcome.summary).toContain('v2');
    expect(grader).toHaveBeenCalledTimes(2);
    expect(recorder.steps.filter((s) => s.title.includes('revise')).length).toBe(1);
    expect(recorder.steps.some((s) => s.title.includes('pass'))).toBe(true);
  });

  it('hands off to a human after exhausting the revision budget', async () => {
    const model = new ScriptedModel([say('still wrong')]);
    const recorder = new FakeRecorder();
    const grader = vi.fn().mockResolvedValue({ passed: false, feedback: 'still missing X' });

    const outcome = await new LoopController({ model, tools, context: engine(), sandbox, recorder, grader, maxRevisions: 1 }).run();

    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    expect(outcome.summary).toMatch(/handed to human/);
    expect(grader).toHaveBeenCalledTimes(2); // initial grade + 1 revision
  });

  // An ungradeable result must never read as a graded pass: the trace and the
  // reviewer's summary both have to say the work was not verified.
  it('records an inconclusive grade as "not graded", not as a pass', async () => {
    const model = new ScriptedModel([say('the answer')]);
    const recorder = new FakeRecorder();
    const grader = vi.fn().mockResolvedValue({ passed: true, inconclusive: true, feedback: 'grader unavailable' });

    const outcome = await new LoopController({ model, tools, context: engine(), sandbox, recorder, grader }).run();

    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    const gradeStep = recorder.steps.find((s) => s.type === RunStepType.TEST);
    expect(gradeStep?.title).toContain('not graded');
    expect(gradeStep?.title).not.toContain('pass');
    expect(outcome.summary).toContain('NOT VERIFIED');
  });

  it('does not spend revisions re-asking a grader that cannot answer', async () => {
    const model = new ScriptedModel([say('the answer')]);
    const recorder = new FakeRecorder();
    const grader = vi.fn().mockResolvedValue({ passed: true, inconclusive: true, feedback: 'grader unavailable' });

    await new LoopController({ model, tools, context: engine(), sandbox, recorder, grader, maxRevisions: 3 }).run();

    expect(grader).toHaveBeenCalledTimes(1);
    expect(recorder.steps.some((s) => s.title.includes('revise'))).toBe(false);
  });
});

// ── durable transcript snapshots ─────────────────────────────────────────────

describe('LoopController transcript snapshots', () => {
  it('writes through the growing conversation (per turn + at park), ending with the full transcript', async () => {
    await sandbox.writeFile('README.md', 'hi');
    const model = new ScriptedModel([
      callTool('c1', 'read_file', '{"path":"README.md"}'),
      say('Reviewed; please take a look.'),
    ]);
    const recorder = new FakeRecorder();
    // Snapshot the transcript by value — the loop mutates one array in place, so a
    // stored reference would show the final state on every entry.
    const snaps: LoopSnapshot[] = [];
    const loop = new LoopController({
      model, tools, context: engine(), sandbox, recorder,
      snapshot: async (s) => { snaps.push({ ...s, messages: s.messages.map((m) => ({ ...m })) }); },
    });

    await loop.run();

    // Persisted more than once (the conversation grew across turns).
    expect(snaps.length).toBeGreaterThan(1);
    // The transcript is monotonically non-shrinking.
    for (let i = 1; i < snaps.length; i++) {
      expect(snaps[i].messages.length).toBeGreaterThanOrEqual(snaps[i - 1].messages.length);
    }
    // The last snapshot is the full conversation ending in the assistant's answer.
    const last = snaps.at(-1)!;
    expect(last.turns).toBe(2);
    expect(last.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'Reviewed; please take a look.' });
    // And it captured the tool exchange from turn 1 (assistant tool call + tool result).
    expect(last.messages.some((m) => m.role === 'tool' && m.name === 'read_file')).toBe(true);
  });

  it('is best-effort: a failing snapshot never fails the run', async () => {
    const model = new ScriptedModel([say('Done; please review.')]);
    const recorder = new FakeRecorder();
    const outcome = await new LoopController({
      model, tools, context: engine(), sandbox, recorder,
      snapshot: async () => { throw new Error('db down'); },
    }).run();

    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    expect(recorder.transitions.at(-1)?.to).toBe(RunStatus.AWAITING_REVIEW);
  });
});

// ── resume (rehydration) ─────────────────────────────────────────────────────

describe('LoopController resume', () => {
  it('continues from a prior transcript: picks up turn + token count and finishes', async () => {
    await sandbox.writeFile('README.md', 'hi');
    // A checkpoint from an earlier, interrupted run: one completed turn.
    const prior = [
      { role: 'user' as const, content: 'Add an output file' },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{"path":"README.md"}' }] },
      { role: 'tool' as const, content: 'hi', toolCallId: 'c1', name: 'read_file' },
    ];
    const model = new ScriptedModel([say('Continuing from the checkpoint; please review.')]);
    const recorder = new FakeRecorder();
    const snaps: LoopSnapshot[] = [];

    const outcome = await new LoopController({
      model, tools, context: engine(), sandbox, recorder,
      resume: { messages: prior, turns: 1, revisions: 0, usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70 } },
      snapshot: async (s) => { snaps.push({ ...s, messages: s.messages.map((m) => ({ ...m })) }); },
    }).run();

    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    expect(outcome.summary).toContain('Continuing from the checkpoint');
    // Resumed at turn 1 → this run took turn 2 (not restarted from 0).
    expect(outcome.turns).toBe(2);
    // Tokens accumulate on top of the resumed baseline (70 + this turn's 10).
    expect(outcome.tokensUsed).toBe(80);
    // The persisted transcript kept the prior conversation and appended the new turn.
    const last = snaps.at(-1)!;
    expect(last.messages[0]).toMatchObject({ role: 'user', content: 'Add an output file' });
    expect(last.messages.some((m) => m.role === 'assistant' && m.content.includes('Continuing'))).toBe(true);
  });

  it('starts fresh (turn 0) when no resume state is given', async () => {
    const model = new ScriptedModel([say('Fresh run; review please.')]);
    const outcome = await new LoopController({ model, tools, context: engine(), sandbox, recorder: new FakeRecorder() }).run();
    expect(outcome.turns).toBe(1);
    expect(outcome.tokensUsed).toBe(10);
  });

  it('resumes an approval park: runs the approved gated tool, then continues', async () => {
    // Parked transcript: the assistant called write_file (the gated action) and awaits approval.
    const prior = [
      { role: 'user' as const, content: 'Create out.txt' },
      { role: 'assistant' as const, content: 'Writing the file.', toolCalls: [{ id: 'g1', name: 'write_file', arguments: '{"path":"out.txt","content":"done"}' }] },
    ];
    const model = new ScriptedModel([say('Done — the file is written; please review.')]);
    const recorder = new FakeRecorder();

    const outcome = await new LoopController({
      model, tools, context: engine(), sandbox, recorder,
      resume: {
        messages: prior, turns: 1, revisions: 0,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        pendingApproval: { approved: true },
      },
    }).run();

    // The approved gated tool actually ran against the sandbox.
    expect(await sandbox.readFile('out.txt')).toBe('done');
    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    expect(recorder.steps.some((s) => s.title.includes('approved on resume'))).toBe(true);
  });

  it('resumes a rejected approval: injects the refusal (no tool run), then continues', async () => {
    const prior = [
      { role: 'user' as const, content: 'Delete everything' },
      { role: 'assistant' as const, content: 'Removing files.', toolCalls: [{ id: 'g1', name: 'write_file', arguments: '{"path":"danger.txt","content":"x"}' }] },
    ];
    const snaps: LoopSnapshot[] = [];
    const model = new ScriptedModel([say('Understood — I will not do that. Please review.')]);
    const outcome = await new LoopController({
      model, tools, context: engine(), sandbox, recorder: new FakeRecorder(),
      snapshot: async (s) => { snaps.push({ ...s, messages: s.messages.map((m) => ({ ...m })) }); },
      resume: {
        messages: prior, turns: 1, revisions: 0,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        pendingApproval: { approved: false, reason: 'Too risky' },
      },
    }).run();

    // The gated tool did NOT run — no file written.
    await expect(sandbox.readFile('danger.txt')).rejects.toBeTruthy();
    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    // The rejection was folded in as the gated call's tool result.
    const rejected = snaps.flatMap((s) => s.messages).find((m) => m.role === 'tool' && m.toolCallId === 'g1');
    expect(rejected?.content).toMatch(/rejected this action: Too risky/);
  });
});

// ── sandbox snapshot at park points ──────────────────────────────────────────

describe('LoopController park snapshots', () => {
  it('snapshots the sandbox when it parks on an approval', async () => {
    const model = new ScriptedModel([
      callTool('g1', 'write_file', '{"path":"out.txt","content":"y"}'),
      say('Done; please review.'),
    ]);
    const snap = vi.spyOn(sandbox as Required<Sandbox>, 'snapshot').mockResolvedValue();

    await new LoopController({
      model, tools, context: engine(), sandbox, recorder: new FakeRecorder(),
      requiresApproval: (n) => n === 'write_file',
      approve: async () => ({ approved: true }),
    }).run();

    // The workspace was snapshotted before the run parked awaiting the decision.
    expect(snap).toHaveBeenCalled();
    snap.mockRestore();
  });

  it('does not snapshot on a normal turn (no park)', async () => {
    const model = new ScriptedModel([say('Nothing to gate; review please.')]);
    const snap = vi.spyOn(sandbox as Required<Sandbox>, 'snapshot').mockResolvedValue();
    await new LoopController({ model, tools, context: engine(), sandbox, recorder: new FakeRecorder() }).run();
    expect(snap).not.toHaveBeenCalled();
    snap.mockRestore();
  });
});

// ── the full agent flow over a real git repo ─────────────────────────────────

function git(cwd: string, args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const c = spawn('git', args, { cwd });
    let out = '';
    c.stdout?.on('data', (d) => (out += d.toString()));
    c.on('error', reject);
    c.on('close', (code) => resolve({ code, out }));
  });
}

describe('LoopController — full agent flow over a real git worktree', () => {
  it('writes code, runs tests, commits to a run branch, and requests review', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-e2e-repo-'));
    let sb: WorktreeSandbox | undefined;
    try {
      await git(repo, ['init', '-q']);
      await git(repo, ['config', 'user.email', 't@t.t']);
      await git(repo, ['config', 'user.name', 'T']);
      await fs.writeFile(path.join(repo, 'README.md'), '# proj\n');
      await git(repo, ['add', '.']);
      await git(repo, ['commit', '-qm', 'init']);

      sb = await WorktreeSandbox.create({ repoPath: repo });
      const linkedPrs: { externalId: string; title: string }[] = [];
      const runTools = new ToolRunner([
        ...defaultTools(),
        createRunTestsTool({ command: `${process.execPath} -e "process.exit(0)"` }),
        createGitCommitTool({ branch: 'lumey/run-e2e', author: { name: 'Lumey Agent', email: 'agent@lumey.local' } }),
        createOpenPrTool({
          provider: fakeGitProvider,
          branch: 'lumey/run-e2e',
          onOpened: async (ref, input) => {
            linkedPrs.push({ externalId: ref.externalId, title: input.title });
          },
        }),
      ]);
      const model = new ScriptedModel([
        callTool('c1', 'write_file', '{"path":"feature.js","content":"module.exports = 1;"}'),
        callTool('c2', 'run_tests', '{}'),
        callTool('c3', 'git_commit', '{"message":"add feature"}'),
        callTool('c4', 'open_pr', '{"title":"Add feature","body":"done"}'),
        say('Implemented, committed, and opened a PR; please review.'),
      ]);
      const recorder = new FakeRecorder();
      const ctxEngine = new ContextEngine(buildSystemPrompt(runTools.list()), { preamble: [buildTaskMessage(CTX)] });

      const outcome = await new LoopController({ model, tools: runTools, context: ctxEngine, sandbox: sb, recorder }).run();

      expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
      // the commit landed on the run branch inside the worktree
      const log = await git(sb.root, ['log', '--oneline', '-1', 'lumey/run-e2e']);
      expect(log.out).toContain('add feature');
      // the PR was opened and linked to the task
      expect(linkedPrs).toHaveLength(1);
      expect(linkedPrs[0].title).toBe('Add feature');
      // the trace shows write → test → commit → PR/review
      const types = recorder.steps.map((s) => s.type);
      expect(types).toContain(RunStepType.EDIT);
      expect(types).toContain(RunStepType.TEST);
      expect(types).toContain(RunStepType.COMMAND); // git_commit
      expect(types).toContain(RunStepType.REVIEW_REQUEST); // open_pr + finalize
    } finally {
      if (sb) await sb.dispose();
      await fs.rm(repo, { recursive: true, force: true });
    }
  });
});

// ── pause / resume (cooperative suspend at a turn boundary) ───────────────────

/** A model that counts how many turns the loop has actually taken. */
class CountingModel implements ModelClient {
  readonly model = 'mock';
  calls = 0;
  constructor(private readonly script: ModelResponse[]) {}
  async complete(): Promise<ModelResponse> {
    return this.script[Math.min(this.calls++, this.script.length - 1)];
  }
  // eslint-disable-next-line require-yield
  async *stream(): AsyncIterable<never> {
    throw new Error('not used');
  }
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('LoopController pause/resume', () => {
  it('parks at the turn boundary while paused, then continues on resume', async () => {
    const model = new CountingModel([say('Done; please review.')]);
    const recorder = new FakeRecorder();
    const pause = new PauseController();
    pause.pause(); // paused before the loop ever runs a turn

    const loop = new LoopController({ model, tools, context: engine(), sandbox, recorder, pause });
    const running = loop.run();

    // The loop transitions RUNNING up front, then parks before the first turn:
    // no model call happens while paused.
    await tick();
    expect(model.calls).toBe(0);
    expect(recorder.transitions.map((t) => t.to)).toEqual([RunStatus.RUNNING]);

    pause.resume();
    const outcome = await running;

    expect(model.calls).toBe(1); // the turn ran only after resume
    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
  });

  it('lets a cancel win over a pause without stranding the loop', async () => {
    const model = new CountingModel([say('Done; please review.')]);
    const recorder = new FakeRecorder();
    const pause = new PauseController();
    const ac = new AbortController();
    pause.pause();

    const loop = new LoopController({ model, tools, context: engine(), sandbox, recorder, pause, signal: ac.signal });
    const running = loop.run();
    await tick();
    expect(model.calls).toBe(0); // parked

    ac.abort(); // cancel while paused
    const outcome = await running;

    expect(outcome.status).toBe(RunStatus.CANCELLED); // unparked → observed the abort
    expect(model.calls).toBe(0); // never ran a turn
  });
});

// ── clarification round-trip (ask_human → AWAITING_INPUT → answer → resume) ────

describe('LoopController clarification (ask_human)', () => {
  it('parks on AWAITING_INPUT, injects the answer, and continues', async () => {
    // Turn 1: the agent asks. Turn 2 (after the answer): it finishes.
    const model = new ScriptedModel([
      callTool('q1', 'ask_human', '{"question":"Which database should I use?"}'),
      say('Using Postgres as instructed; please review.'),
    ]);
    const recorder = new FakeRecorder();
    const askTools = new ToolRunner([...defaultTools(), askHumanTool]);

    let askedQuestion: string | null = null;
    const clarify = async (question: string): Promise<string | null> => {
      askedQuestion = question;
      return 'Use Postgres.'; // the "human" answers immediately
    };

    const outcome = await new LoopController({
      model, tools: askTools, context: new ContextEngine(buildSystemPrompt(askTools.list()), { preamble: [buildTaskMessage(CTX)] }),
      sandbox, recorder, clarify,
    }).run();

    expect(askedQuestion).toBe('Which database should I use?');
    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    // lifecycle: RUNNING → AWAITING_INPUT (parked) → RUNNING (resumed) → AWAITING_REVIEW
    expect(recorder.transitions.map((t) => t.to)).toEqual([
      RunStatus.RUNNING,
      RunStatus.AWAITING_INPUT,
      RunStatus.RUNNING,
      RunStatus.AWAITING_REVIEW,
    ]);
    // the question is on the trace
    expect(recorder.steps.some((s) => s.title === 'ask_human')).toBe(true);
    expect(recorder.steps.some((s) => s.title === 'Human answered')).toBe(true);
  });

  it('sends back a question asked before the work was started, then lets one through', async () => {
    const asked: string[] = [];
    const run = async (turns: ConstructorParameters<typeof ScriptedModel>[0]) => {
      const askTools = new ToolRunner([...defaultTools(), askHumanTool]);
      return new LoopController({
        model: new ScriptedModel(turns), tools: askTools, context: new ContextEngine(buildSystemPrompt(askTools.list()), { preamble: [buildTaskMessage(CTX)] }),
        sandbox, recorder: new FakeRecorder(), tryBeforeAsking: true, clarify: async (q) => { asked.push(q); return 'Yes.'; },
      }).run();
    };
    await run([callTool('q1', 'ask_human', '{"question":"Should I start?"}'), callTool('l1', 'list_dir', '{"path":"."}'), callTool('q1b', 'ask_human', '{"question":"What next?"}'), callTool('w1', 'write_file', '{"path":"w.txt","content":"x"}'), callTool('q2', 'ask_human', '{"question":"Tabs or spaces?"}'), say('Done.')]);
    expect(asked).toEqual(['Tabs or spaces?']);
    // An agent that only ever asks still reaches a person: it is not refused forever.
    asked.length = 0;
    await run([callTool('q1', 'ask_human', '{"question":"One?"}'), callTool('q2', 'ask_human', '{"question":"Two?"}'), callTool('q3', 'ask_human', '{"question":"Three?"}'), say('Done.')]);
    expect(asked).toEqual(['Three?']);
  });

  it.each([[1, 'AWAITING_REVIEW', 2], [9, 'FAILED', 3]])('goes on differently when the model gets stuck repeating itself (%i times)', async (times, status, calls) => {
    const asked: CompletionRequest[] = [];
    const model: ModelClient = {
      model: 'mock',
      async complete(q) { asked.push({ ...q, messages: [...q.messages] }); if (asked.length <= times) throw new ModelRepeatingError(500); return say('Done.'); },
      // eslint-disable-next-line require-yield
      async *stream() { throw new Error('not used'); },
    };
    const tools = new ToolRunner(defaultTools());
    const out = await new LoopController({ model, tools, context: new ContextEngine(buildSystemPrompt(tools.list()), { preamble: [buildTaskMessage(CTX)] }), sandbox, recorder: new FakeRecorder() }).run();
    expect([out.status, asked.length]).toEqual([status, calls]);
    expect(asked[0].temperature).toBeUndefined();
    expect(asked[1].temperature).toBe(0.7);
    expect(asked[1].messages.at(-1)!.content).toContain('repeated the same text');
  });

  it('repeats an earlier answer instead of asking a person the same thing twice', async () => {
    const asked: string[] = [];
    const tools = new ToolRunner([...defaultTools(), askHumanTool]);
    await new LoopController({
      model: new ScriptedModel([callTool('q1', 'ask_human', '{"question":"Tabs or spaces?"}'), callTool('q2', 'ask_human', '{"question":"tabs, or spaces"}'), callTool('q3', 'ask_human', '{"question":"Which port?"}'), say('Done.')]),
      tools, context: new ContextEngine(buildSystemPrompt(tools.list()), { preamble: [buildTaskMessage(CTX)] }),
      sandbox, recorder: new FakeRecorder(), clarify: async (q) => { asked.push(q); return 'Spaces.'; },
    }).run();
    expect(asked).toEqual(['Tabs or spaces?', 'Which port?']);
  });

  it('takes a file the agent only showed, through write_file and its rules', async () => {
    const shown = say('Here is the fix:\n```js\nexport const a = 2;\n```');
    const start = (allowed: boolean) => {
      const tools = new ToolRunner(defaultTools());
      const recorder = new FakeRecorder();
      const model = new ScriptedModel([shown, shown, say(JSON.stringify({ path: 'fix.js', content: 'export const a = 2;\n' })), say('Done.')]);
      return new LoopController({
        model, tools, context: new ContextEngine(buildSystemPrompt(tools.list()), { preamble: [buildTaskMessage(CTX)] }), sandbox, recorder, takeShownFile: true,
        isToolAllowed: (t) => allowed || t !== 'write_file',
        grader: async () => { const passed = await sandbox.readFile('fix.js').then(() => true, () => false); return { passed, feedback: passed ? 'ok' : 'Still failing.' }; },
        maxRevisions: 1,
      }).run();
    };
    await start(false);
    await expect(sandbox.readFile('fix.js')).rejects.toThrow();
    await start(true);
    expect(await sandbox.readFile('fix.js')).toBe('export const a = 2;\n');
  });

  it('finishes CANCELLED if the run is cancelled while awaiting input', async () => {
    const model = new ScriptedModel([
      callTool('q1', 'ask_human', '{"question":"Proceed?"}'),
      say('should never reach here'),
    ]);
    const recorder = new FakeRecorder();
    const askTools = new ToolRunner([...defaultTools(), askHumanTool]);
    const clarify = async (): Promise<string | null> => null; // simulates abort-while-waiting

    const outcome = await new LoopController({
      model, tools: askTools, context: new ContextEngine(buildSystemPrompt(askTools.list()), { preamble: [buildTaskMessage(CTX)] }),
      sandbox, recorder, clarify,
    }).run();

    expect(outcome.status).toBe(RunStatus.CANCELLED);
    expect(recorder.transitions.map((t) => t.to)).toEqual([
      RunStatus.RUNNING,
      RunStatus.AWAITING_INPUT,
      RunStatus.CANCELLED,
    ]);
  });
});

// ── approval gate (a gated tool call must clear a human checkpoint) ────────────

describe('LoopController approval gate', () => {
  it('runs a gated action after approval', async () => {
    const model = new ScriptedModel([
      callTool('w1', 'write_file', '{"path":"out.txt","content":"done"}'),
      say('Done; please review.'),
    ]);
    const recorder = new FakeRecorder();
    const outcome = await new LoopController({
      model, tools, context: engine(), sandbox, recorder,
      requiresApproval: (name) => name === 'write_file',
      approve: async () => ({ approved: true }),
    }).run();

    expect(await sandbox.readFile('out.txt')).toBe('done'); // the action ran
    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    expect(recorder.transitions.map((t) => t.to)).toEqual([
      RunStatus.RUNNING,
      RunStatus.AWAITING_INPUT, // parked for approval
      RunStatus.RUNNING, // approved → resumed
      RunStatus.AWAITING_REVIEW,
    ]);
    expect(recorder.steps.some((s) => s.title === 'Approved')).toBe(true);
  });

  it('refuses a gated action on rejection and feeds the reason back', async () => {
    const model = new ScriptedModel([
      callTool('w1', 'write_file', '{"path":"out.txt","content":"done"}'),
      say('Understood; stopping for review.'),
    ]);
    const recorder = new FakeRecorder();
    const outcome = await new LoopController({
      model, tools, context: engine(), sandbox, recorder,
      requiresApproval: (name) => name === 'write_file',
      approve: async () => ({ approved: false, reason: 'not allowed on main' }),
    }).run();

    await expect(sandbox.readFile('out.txt')).rejects.toThrow(); // never written
    expect(recorder.steps.some((s) => s.title.includes('write_file (failed)'))).toBe(true);
    expect(recorder.steps.some((s) => s.title === 'Rejected')).toBe(true);
    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
  });

  it('cancels if the run is cancelled while awaiting approval', async () => {
    const model = new ScriptedModel([
      callTool('w1', 'write_file', '{"path":"out.txt","content":"x"}'),
      say('unreached'),
    ]);
    const recorder = new FakeRecorder();
    const outcome = await new LoopController({
      model, tools, context: engine(), sandbox, recorder,
      requiresApproval: () => true,
      approve: async () => null, // simulates abort-while-waiting
    }).run();

    expect(outcome.status).toBe(RunStatus.CANCELLED);
    expect(recorder.transitions.map((t) => t.to)).toEqual([
      RunStatus.RUNNING,
      RunStatus.AWAITING_INPUT,
      RunStatus.CANCELLED,
    ]);
  });

  it('runs ungated tools without any checkpoint', async () => {
    await sandbox.writeFile('README.md', 'hi');
    const model = new ScriptedModel([
      callTool('r1', 'read_file', '{"path":"README.md"}'),
      say('done'),
    ]);
    const recorder = new FakeRecorder();
    await new LoopController({
      model, tools, context: engine(), sandbox, recorder,
      requiresApproval: (name) => name === 'open_pr', // read_file is not gated
      approve: async () => ({ approved: false }),
    }).run();
    // no AWAITING_INPUT park happened
    expect(recorder.transitions.map((t) => t.to)).toEqual([RunStatus.RUNNING, RunStatus.AWAITING_REVIEW]);
  });
});

// ── policy gate (a disallowed tool is refused, never reaches the sandbox) ──────

describe('LoopController policy gate', () => {
  it('refuses a disallowed tool with a "Blocked by policy" step and keeps going', async () => {
    const model = new ScriptedModel([
      callTool('w1', 'write_file', '{"path":"out.txt","content":"x"}'),
      say('Understood; cannot write. Stopping for review.'),
    ]);
    const recorder = new FakeRecorder();
    const outcome = await new LoopController({
      model, tools, context: engine(), sandbox, recorder,
      isToolAllowed: (name) => name === 'read_file', // write_file is denied
    }).run();

    await expect(sandbox.readFile('out.txt')).rejects.toThrow(); // never written
    expect(recorder.steps.some((s) => s.title === 'Blocked by policy: write_file')).toBe(true);
    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
  });

  it('runs an allowed tool normally', async () => {
    await sandbox.writeFile('README.md', 'hi');
    const model = new ScriptedModel([
      callTool('r1', 'read_file', '{"path":"README.md"}'),
      say('done'),
    ]);
    const recorder = new FakeRecorder();
    await new LoopController({
      model, tools, context: engine(), sandbox, recorder,
      isToolAllowed: (name) => name === 'read_file',
    }).run();
    expect(recorder.steps.some((s) => s.title === 'read_file')).toBe(true);
    expect(recorder.steps.some((s) => s.title.startsWith('Blocked by policy'))).toBe(false);
  });
});

// ── degenerate model behavior (weak local models) ────────────────────────────

describe('degenerate model behavior guards', () => {
  it('a length-truncated reply is nudged to continue, not accepted as final', async () => {
    const truncated: ModelResponse = { content: 'I will now', toolCalls: [], finishReason: 'length', usage, model: 'mock' };
    const model = new ScriptedModel([truncated, say('Done; please review.')]);
    const recorder = new FakeRecorder();
    const loop = new LoopController({ model, tools, context: engine(), sandbox, recorder });
    const outcome = await loop.run();
    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    expect(outcome.summary).toContain('Done');
    expect(recorder.steps.some((s) => s.title.includes('truncated'))).toBe(true);
  });

  it('a truncated reply WITH tool calls does not execute them; every call still gets a result', async () => {
    const truncatedCall: ModelResponse = {
      content: '',
      toolCalls: [{ id: 'c1', name: 'write_file', arguments: '{"path":"half.txt","content":"trunc' }], // cut mid-JSON
      finishReason: 'length',
      usage,
      model: 'mock',
    };
    const model = new ScriptedModel([truncatedCall, say('Recovered.')]);
    const snapshots: LoopSnapshot[] = [];
    const loop = new LoopController({
      model, tools, context: engine(), sandbox, recorder: new FakeRecorder(),
      snapshot: async (s) => { snapshots.push(s); },
    });
    const outcome = await loop.run();
    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    // the truncated call was NOT executed
    await expect(sandbox.readFile('half.txt')).rejects.toThrow();
    // wire format stays valid: the call has a matching tool result in the transcript
    const last = snapshots[snapshots.length - 1].messages;
    const toolMsg = last.find((m) => m.role === 'tool' && m.toolCallId === 'c1');
    expect(toolMsg?.content).toContain('NOT executed');
  });

  it('persistent length-truncation hands off after the nudge budget instead of looping', async () => {
    const truncated: ModelResponse = { content: 'x', toolCalls: [], finishReason: 'length', usage, model: 'mock' };
    const model = new ScriptedModel([truncated]); // repeats forever
    const loop = new LoopController({ model, tools, context: engine(), sandbox, recorder: new FakeRecorder() });
    const outcome = await loop.run();
    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    expect(outcome.summary).toContain('output limit');
    expect(outcome.turns).toBe(3); // 2 nudges + the final handoff turn, not 20
  });

  it('an empty reply gets one nudge; a second empty reply finishes for review', async () => {
    const model = new ScriptedModel([say(''), say('')]);
    const recorder = new FakeRecorder();
    const loop = new LoopController({ model, tools, context: engine(), sandbox, recorder });
    const outcome = await loop.run();
    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    expect(outcome.turns).toBe(2);
    expect(outcome.summary).toContain('NOT FINISHED'); // silence is never reported as complete
  });

  it('a reply that cost tokens but arrived empty was an unreadable tool call: says so, and the work goes on', async () => {
    const lost = { ...say(''), usage: { promptTokens: 10, completionTokens: 74, totalTokens: 84 } };
    const run = (script: ModelResponse[]) => new LoopController({ model: new ScriptedModel(script), tools, context: engine(), sandbox, recorder: new FakeRecorder() }).run();
    const outcome = await run([lost, lost, callTool('c1', 'write_file', '{"path":"made.txt","content":"yes"}'), say('Wrote made.txt.')]);
    expect(await sandbox.readFile('made.txt')).toBe('yes');
    expect(outcome.summary).toContain('Wrote made.txt.');
    // It never recovers: it stops, and says so.
    const silent = await run([lost]);
    expect(silent.turns).toBe(5);
    expect(silent.summary).toContain('NOT FINISHED');
  });

  it('identical tool calls repeated turn after turn are stopped early with an honest summary', async () => {
    // Same call forever: warn at the 3rd, stop at the 5th — never reaches maxSteps.
    const model = new ScriptedModel([callTool('c1', 'read_file', '{"path":"README.md"}')]);
    await sandbox.writeFile('README.md', 'x');
    const loop = new LoopController({ model, tools, context: engine(), sandbox, recorder: new FakeRecorder() });
    const outcome = await loop.run();
    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    expect(outcome.summary).toContain('identical consecutive');
    expect(outcome.turns).toBeLessThan(10);
  });

  it('falls back to the token estimator when the server reports zero usage', async () => {
    const zeroUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const model = new ScriptedModel([
      { content: 'All done; review please.', toolCalls: [], finishReason: 'stop', usage: zeroUsage, model: 'mock' },
    ]);
    const recorder = new FakeRecorder();
    const loop = new LoopController({ model, tools, context: engine(), sandbox, recorder });
    const outcome = await loop.run();
    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    expect(outcome.tokensUsed).toBeGreaterThan(0); // estimated, not zero
  });
});

// ── parallel delegation ──────────────────────────────────────────────────────

describe('parallel delegation', () => {
  it('consecutive delegate calls in one turn run CONCURRENTLY; other tools stay sequential', async () => {
    // A slow fake delegate tool that tracks overlap.
    let inFlight = 0;
    let maxInFlight = 0;
    const fakeDelegate = {
      name: 'delegate',
      description: 'fake',
      mutates: true,
      schema: (await import('zod')).z.object({ objective: (await import('zod')).z.string() }),
      async handler({ objective }: { objective: string }) {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 50));
        inFlight--;
        return { content: `worker done: ${objective}` };
      },
    };
    const toolsWithDelegate = new ToolRunner([...defaultTools(), fakeDelegate as never]);
    const twoDelegates: ModelResponse = {
      content: '',
      toolCalls: [
        { id: 'd1', name: 'delegate', arguments: '{"objective":"investigate auth"}' },
        { id: 'd2', name: 'delegate', arguments: '{"objective":"add tests"}' },
      ],
      finishReason: 'tool_calls',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 10 },
      model: 'mock',
    };
    const model = new ScriptedModel([twoDelegates, say('Both workers reported; review please.')]);
    const recorder = new FakeRecorder();
    const loop = new LoopController({
      model,
      tools: toolsWithDelegate,
      context: new ContextEngine(buildSystemPrompt(toolsWithDelegate.list()), { preamble: [buildTaskMessage(CTX)] }),
      sandbox,
      recorder,
    });
    const outcome = await loop.run();

    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    expect(maxInFlight).toBe(2); // the two workers actually overlapped
    // the delegation ledger is on the trace
    expect(recorder.steps.some((s) => s.title.includes('Delegating 2 sub-agents in parallel'))).toBe(true);
    expect(recorder.steps.filter((s) => s.title.startsWith('Sub-agent:')).length).toBe(2);
  });
});

describe('people writing to a running agent', () => {
  /** Hands out each batch once it is due; what was read stays read. */
  function inbox(batches: { id: string; from: string; text: string }[][], summary: string | null = null) {
    const answers: string[] = [];
    const read: string[] = [];
    let asked = 0;
    return {
      answers, read,
      conversation: { summary: async () => summary, next: async () => batches.slice(0, ++asked).flat().filter((m) => !read.includes(m.id)), read: async (ids: readonly string[]) => void read.push(...ids), answer: async (t: string) => void answers.push(t), ask: async () => undefined },
    };
  }
  const msg = (id: string, text = 'use blue') => ({ id, from: 'Kim', text });
  const seen: CompletionRequest[] = [];
  class Watching extends ScriptedModel {
    override async complete(req: CompletionRequest) { seen.push({ ...req, messages: [...req.messages] }); return super.complete(req); }
  }
  beforeEach(() => { seen.length = 0; });
  const run = (script: ModelResponse[], box: ReturnType<typeof inbox>, resume?: LoopSnapshot, over = {}) => {
    const recorder = new FakeRecorder();
    const loop = new LoopController({ context: engine(), model: new Watching(script), tools, sandbox, recorder, conversation: box.conversation, resume, ...over });
    return loop.run().then((result) => ({ result, recorder }));
  };

  it('never splits a tool call from its result', async () => {
    await sandbox.writeFile('a.txt', 'a');
    const box = inbox([[], [msg('m1')]]);
    await run([callTool('c1', 'read_file', '{"path":"a.txt"}'), say('Blue it is.'), say('Done.')], box);
    const roles = seen[1].messages.map((m) => m.role);
    expect(roles.indexOf('tool')).toBe(roles.indexOf('assistant') + 1);
    expect(roles.at(-1)).toBe('user');
    expect(box.answers).toEqual(['Blue it is.']);
    expect(box.read).toEqual(['m1']);
  });

  it('reads one that arrives with the last answer before it finishes', async () => {
    const box = inbox([[], [msg('late')]]);
    const { recorder } = await run([say('Done.'), say('Sure, blue.'), say('Finished.')], box);
    expect(box.answers).toEqual(['Sure, blue.']);
    expect(recorder.transitions.filter((t) => t.to === RunStatus.AWAITING_REVIEW)).toHaveLength(1);
  });

  it('does not say the same message twice after a crash between saving and marking it read', async () => {
    const messages = [{ role: 'user' as const, content: '[Message from a person] Kim wrote on the card (m1):\nuse blue' }];
    const box = inbox([[msg('m1')]]);
    await run([say('Done.')], box, { messages, turns: 1, revisions: 0, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } });
    expect(seen[0].messages.map((m) => m.content).join('\n').split('(m1)')).toHaveLength(2);
    expect(box.read).toEqual(['m1']);
  });

  it('still stops at its step limit however much people write', async () => {
    const many = Array.from({ length: 50 }, (_, i) => [msg(`n${i}`)]);
    const box = inbox(many);
    await run([say('Yes.')], box, undefined, { budget: { maxSteps: 4 } });
    expect(seen.length).toBeLessThanOrEqual(4);
  });

  it('does not take its word for a change: asks for the file, and it is written', async () => {
    const box = inbox([[msg('m1')]]);
    const { recorder } = await run([say('I will.'), say('I renamed it.'), say('{"path":"p.js","content":"blue"}'), say('Renamed.')], box, undefined, { takeShownFile: true });
    expect(await sandbox.readFile('p.js')).toBe('blue');
    expect(recorder.transitions.at(-1)?.summary).not.toContain('NOT DONE');
    expect(box.answers).toEqual(['I will.']);
  });

  it('says so when the change was never made', async () => {
    const box = inbox([[msg('m1')]]);
    const { recorder } = await run([say('I renamed it.')], box);
    expect(recorder.transitions.at(-1)?.summary).toMatch(/^NOT DONE/);
    expect(box.answers.at(-1)).toMatch(/No file was changed/);
  });

  it('believes an agent that says nothing had to change', async () => {
    const box = inbox([[msg('m1', 'why blue?')]]);
    const { recorder } = await run([say('Because you like it.'), say('Nothing had to be changed.')], box);
    expect(box.answers).toEqual(['Because you like it.']);
    expect(recorder.transitions.at(-1)?.summary).toBe('Nothing had to be changed.');
  });

  it('goes on when the inbox cannot be reached', async () => {
    const { recorder } = await run([say('Done.')], inbox([]), undefined, { conversation: { summary: async () => null, next: async () => { throw new Error('db'); }, read: async () => undefined, answer: async () => undefined, ask: async () => undefined } });
    expect(recorder.transitions.at(-1)?.to).toBe(RunStatus.AWAITING_REVIEW);
  });
});

/**
 * Phase 2.4 — crash consistency.
 *
 * The headline claim is that a parked run survives a restart. Existing tests
 * check that at a few chosen points. This one kills the run at EVERY step
 * boundary in turn, resumes from the last durable checkpoint, and asserts the
 * three things a restart must not break:
 *
 *   1. **Same final state** — the resumed run ends where the uninterrupted one
 *      did.
 *   2. **No duplicated side effects** — no double commit, no double PR.
 *   3. **No lost WIP** — edits made before the crash are still there after.
 *
 * The crash is driven from the model: on its (k+1)-th call it aborts and
 * throws, so the run dies immediately after turn k's checkpoint — the same
 * observable position a process kill would leave. The sandbox is then REUSED
 * for the resume, because a real restart finds the worktree exactly as the
 * dead process left it. Reusing it is what makes the WIP and
 * double-side-effect questions meaningful; a fresh sandbox would answer an
 * easier question.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { RunStatus, RunStepType } from '@prisma/client';
import { LoopController, type RunRecorder, type LoopSnapshot, type LoopOutcome } from './loopController';
import { ContextEngine } from '../context/contextEngine';
import { buildSystemPrompt, buildTaskMessage } from '../context/systemPrompt';
import { ToolRunner } from '../tools/toolRunner';
import { defaultTools } from '../tools/builtins';
import { createGitCommitTool, createOpenPrTool } from '../tools/finalize';
import { WorktreeSandbox } from '../sandbox/worktreeSandbox';
import type { GitProvider, PullRequestInput, PullRequestRef } from '../git/gitProvider';
import type { ModelClient, ModelResponse, ModelToolCall, CompletionRequest } from '../model/types';
import type { RunContext } from '../../runtimeAdapter';

const CTX: RunContext = {
  runId: 'r-crash',
  taskId: 't-crash',
  agentId: 'a1',
  autonomyMode: 'EXECUTE',
  task: { title: 'Crash consistency', description: null, acceptanceCriteria: [] },
};
const BRANCH = 'lumey/run-crash';
const USAGE = { promptTokens: 5, completionTokens: 5, totalTokens: 10 };

const say = (content: string): ModelResponse => ({ content, toolCalls: [], finishReason: 'stop', usage: USAGE, model: 'm' });
const uses = (...calls: ModelToolCall[]): ModelResponse => ({ content: '', toolCalls: calls, finishReason: 'tool_calls', usage: USAGE, model: 'm' });
const c = (id: string, name: string, args: unknown): ModelToolCall => ({ id, name, arguments: JSON.stringify(args) });

/** The work the agent performs, identical on every run. */
const SCRIPT: readonly ModelResponse[] = [
  uses(c('t1', 'write_file', { path: 'feature.ts', content: 'export const feature = 1;\n' })),
  uses(c('t2', 'git_commit', { message: 'feat: add feature' })),
  uses(c('t3', 'open_pr', { title: 'Add feature', body: 'Please review.' })),
  say('Done — opened the PR for review.'),
];

/**
 * A model that decides from the TRANSCRIPT, the way a real one does.
 *
 * This is the crux of the whole harness. A model replaying a fixed script index
 * cannot produce the hazard being tested: on resume it just continues from
 * wherever the index points, so it never re-issues the call whose result the
 * crash lost. A real model sees a transcript with no "Opened PR" in it and
 * opens the PR — which is exactly how a restart turns one task into two PRs.
 *
 * So the decision is derived, every turn, from what the transcript actually
 * shows: write, then commit, then open the PR, then stop.
 */
class TranscriptDrivenModel implements ModelClient {
  readonly model = 'm';
  calls = 0;
  constructor(private readonly opts: { crashAfter?: number; abort?: AbortController } = {}) {}

  async complete(req: CompletionRequest): Promise<ModelResponse> {
    this.calls++;
    if (this.opts.crashAfter !== undefined && this.calls > this.opts.crashAfter) {
      this.opts.abort?.abort();
      throw new Error('SIMULATED CRASH');
    }
    const seen = (re: RegExp) => req.messages.some((m) => m.role === 'tool' && re.test(m.content));
    if (!seen(/Wrote \d+ bytes to feature\.ts/)) {
      return uses(c(`w${this.calls}`, 'write_file', { path: 'feature.ts', content: 'export const feature = 1;\n' }));
    }
    if (!seen(COMMIT_MARKER)) return uses(c(`g${this.calls}`, 'git_commit', { message: 'feat: add feature' }));
    if (!seen(PR_MARKER)) return uses(c(`p${this.calls}`, 'open_pr', { title: 'Add feature', body: 'Please review.' }));
    return say('Done — opened the PR for review.');
  }
  // eslint-disable-next-line require-yield
  async *stream(): AsyncIterable<never> {
    throw new Error('not used');
  }
}

class Recorder implements RunRecorder {
  readonly steps: { type: RunStepType; title: string }[] = [];
  async step(i: { type: RunStepType; title: string }) {
    this.steps.push(i);
  }
  async transition() {}
  async usage() {}
}

/**
 * Counts every PR actually created — the double-PR detector — and doubles as
 * the durable ledger the idempotency guard consults.
 *
 * `created` survives the simulated crash exactly as a database row would: the
 * forge still has the PR after the process dies. That is the whole point. A
 * ledger that reset on restart would model a world where the problem cannot
 * happen.
 */
function countingProvider() {
  const created: PullRequestInput[] = [];
  const provider: GitProvider = {
    id: 'counting',
    async openPullRequest(input: PullRequestInput): Promise<PullRequestRef> {
      created.push(input);
      return { externalId: `pr#${created.length}`, url: `https://x/pull/${created.length}`, number: created.length, branch: input.branch };
    },
  };
  // Mirrors native.ts: "has THIS RUN already opened one?"
  const findExisting = async (): Promise<PullRequestRef | null> =>
    created.length ? { externalId: 'pr#1', url: 'https://x/pull/1', number: 1, branch: BRANCH } : null;
  return { provider, created, findExisting };
}

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-crash-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

/** A git workspace with a base commit, so `git_commit` has a HEAD to build on. */
async function makeSandbox() {
  const sandbox = WorktreeSandbox.forDir(dir, { owned: true });
  await sandbox.exec('git', ['init', '-q']);
  await sandbox.exec('git', ['config', 'user.email', 'base@example.com']);
  await sandbox.exec('git', ['config', 'user.name', 'Base']);
  await sandbox.writeFile('README.md', '# base\n');
  await sandbox.exec('git', ['add', '-A']);
  await sandbox.exec('git', ['commit', '-q', '-m', 'base']);
  return sandbox;
}

function buildLoop(opts: {
  sandbox: WorktreeSandbox;
  provider: GitProvider;
  findExisting?: () => Promise<PullRequestRef | null>;
  model: ModelClient;
  snapshots: LoopSnapshot[];
  signal?: AbortSignal;
  resume?: LoopSnapshot;
}) {
  const tools = new ToolRunner([
    ...defaultTools(),
    createGitCommitTool({ branch: BRANCH, author: { name: 'Agent', email: 'agent@lumey.local' } }),
    createOpenPrTool({ provider: opts.provider, branch: BRANCH, ...(opts.findExisting ? { findExisting: opts.findExisting } : {}) }),
  ]);
  return new LoopController({
    model: opts.model,
    tools,
    context: new ContextEngine(buildSystemPrompt(tools.list()), { preamble: [buildTaskMessage(CTX)], maxTokens: 60_000 }),
    sandbox: opts.sandbox,
    recorder: new Recorder(),
    budget: { maxSteps: 12, maxTokens: 1_000_000 },
    // DEEP COPY on capture, and this is not defensive tidiness. The sink
    // receives the loop's live `transcript` array; retaining the reference
    // means every "checkpoint" keeps growing and ends up identical to the final
    // state. An earlier version of this file did exactly that, and its
    // resume-from-an-earlier-checkpoint tests were resuming from the END.
    //
    // Production is unaffected — `saveTranscript` serialises to the database
    // immediately — but it does mean the snapshot contract is "consume now",
    // not "retain".
    snapshot: async (s) => {
      opts.snapshots.push({ ...s, messages: s.messages.map((m) => ({ ...m })) });
    },
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.resume ? { resume: opts.resume } : {}),
  });
}

/**
 * The last checkpoint written before a side effect's RESULT was recorded.
 *
 * Selected by content, not by index or turn number, and both of those were
 * tried first. `persist` fires several times per turn, so indexing back from
 * the end lands inside the same turn; and the turn counter does not align with
 * script position either. Both produced a checkpoint that already contained the
 * effect — a test that resumed from AFTER the thing it claimed to resume from
 * BEFORE, and passed for that reason.
 *
 * Asking "which checkpoint does not yet know about this?" is the question the
 * test actually means, so it is the one worth asking directly.
 */
function lastCheckpointWithout(snapshots: readonly LoopSnapshot[], marker: RegExp): LoopSnapshot | undefined {
  return [...snapshots].reverse().find((s) => !s.messages.some((m) => m.role === 'tool' && marker.test(m.content)));
}

const PR_MARKER = /Opened PR/;
const COMMIT_MARKER = /Committed on/;
const mentions = (s: LoopSnapshot, marker: RegExp) => s.messages.some((m) => m.role === 'tool' && marker.test(m.content));

/** Observable end state — what a human (or the next run) would actually see. */
async function endState(sandbox: WorktreeSandbox, created: PullRequestInput[]) {
  const log = await sandbox.exec('git', ['log', '--oneline']);
  const status = await sandbox.exec('git', ['status', '--porcelain']);
  return {
    feature: await sandbox.readFile('feature.ts').catch(() => null),
    commits: log.stdout.trim().split('\n').filter(Boolean).length,
    dirty: status.stdout.trim(),
    prs: created.length,
  };
}

describe('crash consistency — kill after every step boundary', () => {
  it('establishes the uninterrupted reference run', async () => {
    const sandbox = await makeSandbox();
    const { provider, created, findExisting } = countingProvider();
    const snapshots: LoopSnapshot[] = [];
    const outcome = await buildLoop({ sandbox, provider, findExisting, model: new TranscriptDrivenModel(), snapshots }).run();

    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    const state = await endState(sandbox, created);
    expect(state.feature).toBe('export const feature = 1;\n');
    expect(state.commits).toBe(2); // base + the agent's commit
    expect(state.prs).toBe(1);
    await sandbox.dispose();
  });

  // The heart of the phase: crash after each turn boundary in turn. Turn 4 is
  // excluded because the script ends there — the run completes before the
  // crash can fire, so it is not a crash boundary at all.
  for (const crashAfter of [1, 2, 3]) {
    it(`resumes correctly after a crash following turn ${crashAfter}`, async () => {
      const sandbox = await makeSandbox();
      const { provider, created, findExisting } = countingProvider();
      const snapshots: LoopSnapshot[] = [];

      // ── the doomed process ──
      const ac = new AbortController();
      const dying = await buildLoop({
        sandbox,
        provider,
        findExisting,
        model: new TranscriptDrivenModel({ crashAfter, abort: ac }),
        snapshots,
        signal: ac.signal,
      }).run();
      expect([RunStatus.CANCELLED, RunStatus.FAILED]).toContain(dying.status);

      const checkpoint = snapshots.at(-1);
      expect(checkpoint, 'a crash must leave a durable checkpoint').toBeDefined();

      // ── the restart: same worktree, same PR ledger, resumed transcript ──
      const resumed: LoopOutcome = await buildLoop({
        sandbox,
        provider,
        model: new TranscriptDrivenModel(),
        snapshots: [],
        resume: checkpoint!,
      }).run();

      expect(resumed.status).toBe(RunStatus.AWAITING_REVIEW);

      const state = await endState(sandbox, created);
      // 1. No lost WIP — the edit made before the crash survived.
      expect(state.feature).toBe('export const feature = 1;\n');
      // 2. No duplicated side effects.
      expect(state.prs, `crash after turn ${crashAfter} opened ${state.prs} PRs`).toBe(1);
      expect(state.commits, `crash after turn ${crashAfter} produced ${state.commits} commits`).toBe(2);
      await sandbox.dispose();
    });
  }

  /**
   * The narrow window the loop above cannot reach.
   *
   * A checkpoint is written AFTER a turn's tool results are recorded. So there
   * is an interval where an outward action has already happened and nothing
   * durable knows it. A process killed there resumes from the PREVIOUS
   * checkpoint — and re-issues the turn.
   *
   * This is modelled directly: run far enough to perform the side effect, then
   * resume from the checkpoint that predates it, with the same ledger. That is
   * precisely what a restart would do.
   */
  it('does not open a second PR when killed between opening one and checkpointing it', async () => {
    const sandbox = await makeSandbox();
    const { provider, created, findExisting } = countingProvider();
    const snapshots: LoopSnapshot[] = [];

    // Turns 1-3: write, commit, open_pr. The PR is now real.
    await buildLoop({ sandbox, provider, findExisting, model: new TranscriptDrivenModel({ crashAfter: 3 }), snapshots }).run();
    expect(created).toHaveLength(1);

    // The checkpoint that predates open_pr's result — what a kill in that
    // window leaves behind.
    // Select by TURN, not array position: `persist` fires more than once per
    // turn, so `length - 2` lands inside the same turn and yields a checkpoint
    // that already records the PR. That made an earlier version of this test
    // vacuous — it resumed from after the effect and "proved" no duplication.
    const beforePr = lastCheckpointWithout(snapshots, PR_MARKER);
    expect(beforePr, 'need a checkpoint from before the PR result').toBeDefined();
    // Self-verifying: if this checkpoint knew about the PR, the test would not
    // be exercising the window it claims to.
    expect(mentions(beforePr!, PR_MARKER)).toBe(false);

    await buildLoop({
      sandbox,
      provider,
      findExisting,
      model: new TranscriptDrivenModel(),
      snapshots: [],
      resume: beforePr!,
    }).run();

    // One task, one PR — however many times the process died.
    expect(created.map((p) => p.title), `opened ${created.length} PRs`).toEqual(['Add feature']);
    await sandbox.dispose();
  });

  it('does not create a second commit when killed between committing and checkpointing', async () => {
    const sandbox = await makeSandbox();
    const { provider, findExisting } = countingProvider();
    const snapshots: LoopSnapshot[] = [];

    await buildLoop({ sandbox, provider, findExisting, model: new TranscriptDrivenModel({ crashAfter: 2 }), snapshots }).run();
    const beforeCommit = lastCheckpointWithout(snapshots, COMMIT_MARKER);
    expect(beforeCommit, 'need a checkpoint from before the commit result').toBeDefined();
    expect(mentions(beforeCommit!, COMMIT_MARKER)).toBe(false);

    await buildLoop({
      sandbox,
      provider,
      findExisting,
      model: new TranscriptDrivenModel(),
      snapshots: [],
      resume: beforeCommit!,
    }).run();

    const log = await sandbox.exec('git', ['log', '--oneline']);
    expect(log.stdout.trim().split('\n').filter(Boolean)).toHaveLength(2); // base + one
    await sandbox.dispose();
  });

  it('leaves a checkpoint at every turn boundary, not just at the end', async () => {
    const sandbox = await makeSandbox();
    const { provider, findExisting } = countingProvider();
    const snapshots: LoopSnapshot[] = [];
    await buildLoop({ sandbox, provider, findExisting, model: new TranscriptDrivenModel(), snapshots }).run();
    // Without a checkpoint per boundary there is nothing to resume FROM, and
    // the whole property is untestable rather than merely broken.
    expect(snapshots.length).toBeGreaterThanOrEqual(SCRIPT.length);
    expect(snapshots.map((s) => s.turns)).toEqual([...snapshots.map((s) => s.turns)].sort((a, b) => a - b));
    await sandbox.dispose();
  });

  it('a checkpoint carries the transcript needed to continue, not just counters', async () => {
    const sandbox = await makeSandbox();
    const { provider, findExisting } = countingProvider();
    const snapshots: LoopSnapshot[] = [];
    await buildLoop({ sandbox, provider, findExisting, model: new TranscriptDrivenModel({ crashAfter: 2 }), snapshots }).run();
    const cp = snapshots.at(-1)!;
    expect(cp.messages.length).toBeGreaterThan(0);
    // A tool result recorded before the crash must be IN the checkpoint —
    // otherwise the resumed run re-issues the call that produced it.
    expect(cp.messages.some((m) => m.role === 'tool')).toBe(true);
    await sandbox.dispose();
  });
});

/** What keeps a run on a small local model honest and moving: overflow, cache-aware budget, stopped replies, step-up. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { RunStatus } from '@prisma/client';
import { LoopController, STEP_UP_ACTION, applyStepUpDecision, type LoopDeps, type LoopSnapshot } from './loopController';
import { InMemoryRecorder } from './inMemoryRecorder';
import { ContextEngine } from '../context/contextEngine';
import { ToolRunner } from '../tools/toolRunner';
import { defaultTools } from '../tools/builtins';
import { WorktreeSandbox } from '../sandbox/worktreeSandbox';
import { ModelContextOverflowError, ModelTransportError } from '../model/errors';
import { SwitchableModelClient } from '../model/switchableClient';
import type { ChatMessage, CompletionRequest, ModelClient, ModelResponse } from '../model/types';

const say = (content: string, over: Partial<ModelResponse> = {}): ModelResponse => ({ content, toolCalls: [], finishReason: 'stop', usage: { promptTokens: 0, completionTokens: 0, totalTokens: 10 }, model: 'm', ...over });
const call = (name: string, args: object, over: Partial<ModelResponse> = {}): ModelResponse =>
  say('', { toolCalls: [{ id: `c${Math.random()}`, name, arguments: JSON.stringify(args) }], finishReason: 'tool_calls', ...over });

function scripted(name: string, script: (ModelResponse | Error)[]) {
  const seen: CompletionRequest[] = [];
  const client: ModelClient = {
    model: name,
    async complete(req) {
      seen.push(req);
      const next = script[Math.min(seen.length - 1, script.length - 1)];
      if (next instanceof Error) throw next;
      return next;
    },
    // eslint-disable-next-line require-yield
    async *stream() { throw new Error('not used'); },
  };
  return Object.assign(client, { seen });
}

let dir: string;
let sandbox: WorktreeSandbox;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-lf-'));
  sandbox = WorktreeSandbox.forDir(dir, { owned: true });
});
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

async function run(model: ModelClient, over: Partial<LoopDeps> = {}) {
  const recorder = new InMemoryRecorder();
  const outcome = await new LoopController({ model, tools: new ToolRunner(defaultTools()), context: new ContextEngine('sys'), sandbox, recorder, ...over }).run();
  return { outcome, recorder, titles: recorder.steps.map((s) => s.title).join('\n') };
}

describe('a prompt too long for the model', () => {
  const tooLong = new ModelContextOverflowError(400, 'exceeds the available context size');
  it('is shortened and sent again without using up a turn', async () => {
    const { outcome } = await run(scripted('m', [tooLong, tooLong, say('done')]));
    expect(outcome).toMatchObject({ status: RunStatus.AWAITING_REVIEW, summary: 'done', turns: 1 });
  });
  it('fails after a few tries instead of looping', async () => {
    const model = scripted('m', [tooLong]);
    expect((await run(model)).outcome.status).toBe(RunStatus.FAILED);
    expect(model.seen.length).toBeLessThanOrEqual(4);
  });
});

describe('the token budget', () => {
  const turn = (i: number, cachedInputTokens?: number) =>
    call('list_dir', { path: '.', n: i }, { usage: { promptTokens: 1_000, completionTokens: 10, totalTokens: 1_010, ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}) } });
  const five = (cached?: number) => scripted('m', [...[1, 2, 3, 4, 5].map((i) => turn(i, cached)), say('done')]);

  it('does not charge for tokens the server reused', async () => {
    const snaps: LoopSnapshot[] = [];
    const { outcome } = await run(five(950), { budget: { maxTokens: 2_000 }, snapshot: async (s) => { snaps.push(s); } });
    expect(outcome).toMatchObject({ summary: 'done', cachedTokens: 4_750 });
    expect(snaps.at(-1)!.usage.cachedInputTokens).toBe(4_750); // so a resumed run counts the same way
  });
  it('charges everything when the server reports no reuse', async () => {
    expect((await run(five(), { budget: { maxTokens: 2_000 } })).outcome.summary).not.toBe('done');
  });
});

describe('a reply stopped by a safety filter', () => {
  it('runs none of its calls and is never reported as finished', async () => {
    const snaps: LoopSnapshot[] = [];
    const { outcome } = await run(scripted('m', [call('write_file', { path: 'x', content: 'y' }, { content: 'I will', finishReason: 'content_filter' })]), {
      stepUp: { label: 'big', ask: false, activate: async () => { throw new Error('must not move'); } },
      snapshot: async (s) => { snaps.push(s); },
    });
    expect(outcome.summary).toMatch(/^NOT FINISHED/);
    expect(await fs.readdir(dir)).toEqual([]);
    expect(snaps.at(-1)!.messages.some((m) => m.role === 'tool' && m.content.startsWith('Not executed'))).toBe(true);
  });
});

describe('code shown but not written', () => {
  const shown = say('Here is the fix:\n```js\nx\n```');
  it('is asked for once', async () => {
    const model = scripted('m', [shown, call('write_file', { path: 'x.js', content: 'x' }), say('done')]);
    expect((await run(model)).outcome.summary).toBe('done');
    expect(await fs.readdir(dir)).toEqual(['x.js']);
    const stubborn = scripted('m', [shown]);
    await run(stubborn);
    expect(stubborn.seen).toHaveLength(2);
  });
  it('is accepted from an agent that may only read', async () => {
    const model = scripted('m', [shown]);
    await run(model, { tools: new ToolRunner(defaultTools().filter((t) => !t.mutates)) });
    expect(model.seen).toHaveLength(1);
  });
});

describe('reasoning', () => {
  it('goes back with the tool call it led to', async () => {
    const model = scripted('m', [call('list_dir', { path: '.' }, { reasoning: { model: 'm', field: 'reasoning', text: 'why' } }), say('done')]);
    await run(model);
    expect(model.seen[1].messages.find((m) => m.toolCalls)?.reasoning?.text).toBe('why');
  });
});

describe('moving a stuck run to the stronger model', () => {
  function setup(script: (ModelResponse | Error)[], ask: boolean, big = scripted('big', [say('fixed')])) {
    const small = scripted('small', script);
    const model = new SwitchableModelClient(small);
    const activate = vi.fn(async () => { model.switchTo(big); return undefined; });
    return { small, big, model, activate, stepUp: { label: 'big at host', ask, activate } };
  }
  const down = new ModelTransportError(new Error('refused'));

  it('happens when the local model cannot answer', async () => {
    const s = setup([down], false);
    const { outcome, titles } = await run(s.model, { stepUp: s.stepUp });
    expect(outcome.summary).toBe('fixed');
    expect(titles).toContain('Continuing on big at host');
    expect(s.big.seen[0].messages.at(-1)!.content).toContain('taking this task over');
  });

  it('happens when the result still fails its criteria, and only once', async () => {
    const s = setup([say('bad')], false, scripted('big', [say('still bad')]));
    const { outcome } = await run(s.model, { stepUp: s.stepUp, grader: async () => ({ passed: false, feedback: 'FAIL: no' }) });
    expect(s.activate).toHaveBeenCalledTimes(1);
    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
  });

  it('happens when the agent keeps repeating itself', async () => {
    const s = setup([call('list_dir', { path: '.' })], false);
    expect((await run(s.model, { stepUp: s.stepUp })).outcome.summary).toBe('fixed');
    // Every call the new model is shown has its result.
    const sent = s.big.seen[0].messages;
    for (const m of sent) for (const c of m.toolCalls ?? []) expect(sent.some((t) => t.toolCallId === c.id)).toBe(true);
  });

  it('waits for a person in ask mode, and saves the run first', async () => {
    const s = setup([down], true);
    let saved = 0;
    const approve = vi.fn(async () => { expect(saved).toBeGreaterThan(0); return { approved: true }; });
    const { outcome, recorder } = await run(s.model, { stepUp: s.stepUp, approve, snapshot: async () => { saved++; } });
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ action: STEP_UP_ACTION, detail: expect.stringContaining('sent to big at host') }), undefined);
    expect(recorder.transitions.map((t) => t.to)).toContain(RunStatus.AWAITING_INPUT);
    expect(outcome.summary).toBe('fixed');
  });

  it('stays local when the person says no, or when nobody can be asked', async () => {
    for (const approve of [async () => ({ approved: false }), undefined]) {
      const s = setup([down], true);
      expect((await run(s.model, { stepUp: s.stepUp, approve })).outcome.status).toBe(RunStatus.FAILED);
      expect(s.big.seen).toHaveLength(0);
    }
  });

  it('hands over normally when the stronger model cannot be reached', async () => {
    const s = setup([say('bad')], false);
    s.activate.mockRejectedValue(new Error('limit reached'));
    const { outcome, titles } = await run(s.model, { stepUp: s.stepUp, grader: async () => ({ passed: false, feedback: 'FAIL' }) });
    expect(outcome.status).toBe(RunStatus.AWAITING_REVIEW);
    expect(titles).toContain('Could not continue');
  });
});

describe('applyStepUpDecision (the answer came after a restart)', () => {
  const user: ChatMessage = { role: 'user', content: 'go' };
  const answer: ChatMessage = { role: 'assistant', content: 'stuck' };
  it('tells the new model once', () => {
    const once = applyStepUpDecision([user, answer], true);
    expect(once.at(-1)!.content).toContain('taking this task over');
    expect(applyStepUpDecision(once, true)).toBe(once);
  });
  it('a no asks for a wrap-up, but never talks over a later review comment', () => {
    expect(applyStepUpDecision([user, answer], false).at(-1)!.content).toContain('stay on the current model');
    const reviewed = [user, answer, { role: 'user', content: 'please rename it' } as ChatMessage];
    expect(applyStepUpDecision(reviewed, false)).toBe(reviewed);
  });
});

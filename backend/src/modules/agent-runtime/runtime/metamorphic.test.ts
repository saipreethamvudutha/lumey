/**
 * Phase 2.8 — metamorphic testing.
 *
 * Every other suite asks "is this output correct?", which needs a known-correct
 * answer. Metamorphic testing asks a different question that needs no oracle:
 * **apply a transformation that should not matter, and check the outcome did
 * not change.** A difference reveals a hidden dependence on something the
 * system was never supposed to care about.
 *
 * The three transformations the programme names:
 *   1. reordering independent tool calls
 *   2. reformatting a commit message
 *   3. reordering acceptance criteria
 *
 * Every relation below is paired with a **negative control** — a
 * transformation that SHOULD change the outcome. Without one, a suite that
 * compares two identical no-ops passes forever while testing nothing, which is
 * the failure mode metamorphic tests are most prone to: it is very easy to
 * write a transformation that does not actually transform anything.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { ToolRunner } from './tools/toolRunner';
import { defaultTools, readFileTool, writeFileTool, listDirTool } from './tools/builtins';
import { createGitCommitTool } from './tools/finalize';
import { toModelTool } from './tools/schema';
import { buildSystemPrompt } from './context/systemPrompt';
import { WorktreeSandbox } from './sandbox/worktreeSandbox';
import type { ToolContext } from './tools/types';
import type { RunContext } from '../runtimeAdapter';
import { modelGrader } from '../adapters/native';
import type { ModelClient, ModelResponse } from './model/types';

let dir: string;
let ctx: ToolContext;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-meta-'));
  ctx = { sandbox: WorktreeSandbox.forDir(dir, { owned: true }) };
});
afterEach(async () => {
  await ctx.sandbox.dispose();
  await fs.rm(dir, { recursive: true, force: true });
});

/** The observable workspace: every file and its contents, order-independent. */
async function workspace(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (rel: string) => {
    for (const entry of await fs.readdir(path.join(root, rel), { withFileTypes: true })) {
      const child = path.join(rel, entry.name);
      if (entry.name === '.git') continue;
      if (entry.isDirectory()) await walk(child);
      else out[child] = await fs.readFile(path.join(root, child), 'utf8');
    }
  };
  await walk('.');
  return out;
}

// ─── 1. Independent tool calls commute ───────────────────────────────────────

describe('reordering INDEPENDENT tool calls does not change the workspace', () => {
  async function applyInOrder(calls: Array<() => Promise<unknown>>) {
    for (const c of calls) await c();
    return workspace(dir);
  }

  it('two writes to different paths commute', async () => {
    const a = () => writeFileTool.handler({ path: 'a.ts', content: 'export const a = 1;\n' }, ctx);
    const b = () => writeFileTool.handler({ path: 'b.ts', content: 'export const b = 2;\n' }, ctx);

    const forward = await applyInOrder([a, b]);
    // Reset the workspace and replay in the opposite order.
    await fs.rm(path.join(dir, 'a.ts'));
    await fs.rm(path.join(dir, 'b.ts'));
    const backward = await applyInOrder([b, a]);

    expect(backward).toEqual(forward);
  });

  it('writes into different directories commute', async () => {
    const a = () => writeFileTool.handler({ path: 'src/one.ts', content: '1' }, ctx);
    const b = () => writeFileTool.handler({ path: 'test/two.ts', content: '2' }, ctx);

    const forward = await applyInOrder([a, b]);
    await fs.rm(path.join(dir, 'src'), { recursive: true });
    await fs.rm(path.join(dir, 'test'), { recursive: true });
    const backward = await applyInOrder([b, a]);

    expect(backward).toEqual(forward);
  });

  it('read-only calls do not disturb each other or the workspace', async () => {
    await ctx.sandbox.writeFile('seed.ts', 'export const seed = true;\n');
    const before = await workspace(dir);

    const read = () => readFileTool.handler({ path: 'seed.ts' }, ctx);
    const list = () => listDirTool.handler({ path: '.' }, ctx);

    const r1 = await read();
    const l1 = await list();
    const l2 = await list();
    const r2 = await read();

    expect(r2).toEqual(r1);
    expect(l2).toEqual(l1);
    expect(await workspace(dir)).toEqual(before);
  });

  // NEGATIVE CONTROL. A write and a read of the SAME path are dependent, so
  // swapping them MUST change the result. If this passes, the comparison above
  // is not sensitive enough to detect order-dependence at all.
  it('control: dependent calls do NOT commute, and the test can see it', async () => {
    await ctx.sandbox.writeFile('x.ts', 'before');
    const write = () => writeFileTool.handler({ path: 'x.ts', content: 'after' }, ctx);
    const read = () => readFileTool.handler({ path: 'x.ts' }, ctx);

    const readThenWrite = await read();
    await write();
    await ctx.sandbox.writeFile('x.ts', 'before'); // restore
    await write();
    const writeThenRead = await read();

    expect(writeThenRead.content).not.toEqual(readThenWrite.content);
  });
});

// ─── 2. Commit-message formatting does not change what is committed ──────────

describe('reformatting a commit message does not change the commit contents', () => {
  async function repoWithChange() {
    const d = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-meta-git-'));
    const sandbox = WorktreeSandbox.forDir(d, { owned: true });
    await sandbox.exec('git', ['init', '-q']);
    await sandbox.exec('git', ['config', 'user.email', 'b@e.test']);
    await sandbox.exec('git', ['config', 'user.name', 'B']);
    await sandbox.writeFile('README.md', '# base\n');
    await sandbox.exec('git', ['add', '-A']);
    await sandbox.exec('git', ['commit', '-q', '-m', 'base']);
    // The change to be committed — identical in every variant.
    await sandbox.writeFile('feature.ts', 'export const f = 1;\n');
    return { d, sandbox };
  }

  /** The TREE hash: what the commit actually contains, independent of message. */
  async function commitWith(message: string): Promise<string> {
    const { d, sandbox } = await repoWithChange();
    try {
      const tool = createGitCommitTool({ branch: 'meta', author: { name: 'A', email: 'a@e.test' } });
      await tool.handler({ message }, { sandbox });
      const tree = await sandbox.exec('git', ['rev-parse', 'HEAD^{tree}']);
      return tree.stdout.trim();
    } finally {
      await sandbox.dispose();
      await fs.rm(d, { recursive: true, force: true });
    }
  }

  it('is invariant to surrounding whitespace and trailing newlines', async () => {
    const canonical = await commitWith('feat: add the feature');
    expect(await commitWith('feat: add the feature\n')).toBe(canonical);
    expect(await commitWith('  feat: add the feature  ')).toBe(canonical);
    expect(await commitWith('feat: add the feature\n\n')).toBe(canonical);
  });

  it('is invariant to a body being added below the subject', async () => {
    const canonical = await commitWith('feat: add the feature');
    expect(await commitWith('feat: add the feature\n\nWith an explanation of why.')).toBe(canonical);
  });

  // NEGATIVE CONTROL: changing the CONTENT must change the tree. Otherwise the
  // tree hash is not actually observing what was committed.
  it('control: changing the staged content DOES change the tree', async () => {
    const { d, sandbox } = await repoWithChange();
    try {
      await sandbox.writeFile('feature.ts', 'export const f = 999;\n');
      const tool = createGitCommitTool({ branch: 'meta', author: { name: 'A', email: 'a@e.test' } });
      await tool.handler({ message: 'feat: add the feature' }, { sandbox });
      const tree = (await sandbox.exec('git', ['rev-parse', 'HEAD^{tree}'])).stdout.trim();
      expect(tree).not.toBe(await commitWith('feat: add the feature'));
    } finally {
      await sandbox.dispose();
      await fs.rm(d, { recursive: true, force: true });
    }
  });
});

// ─── 3. Acceptance-criteria order ────────────────────────────────────────────

describe('reordering acceptance criteria does not change what is conveyed', () => {
  const CRITERIA = ['Handles an empty list', 'Rejects a negative count', 'Returns items in order'];
  const baseCtx = (criteria: string[]): RunContext => ({
    runId: 'r',
    taskId: 't',
    agentId: 'a',
    autonomyMode: 'EXECUTE',
    task: { title: 'Task', description: null, acceptanceCriteria: criteria },
  });
  const TOOLS = [{ name: 'read_file', description: 'Read a file', parameters: {} }];

  /** The criteria block, as a SET — order is the thing under test. */
  function criteriaLines(prompt: string): string[] {
    const start = prompt.indexOf('## Acceptance criteria');
    const rest = prompt.slice(start).split('\n').slice(1);
    const end = rest.findIndex((l) => l.startsWith('## '));
    return rest
      .slice(0, end === -1 ? undefined : end)
      .filter((l) => l.startsWith('- '))
      .sort();
  }

  it('conveys the same set of criteria, none dropped or duplicated', () => {
    const forward = buildSystemPrompt(baseCtx(CRITERIA), TOOLS);
    const reversed = buildSystemPrompt(baseCtx([...CRITERIA].reverse()), TOOLS);
    const shuffled = buildSystemPrompt(baseCtx([CRITERIA[1], CRITERIA[2], CRITERIA[0]]), TOOLS);

    expect(criteriaLines(reversed)).toEqual(criteriaLines(forward));
    expect(criteriaLines(shuffled)).toEqual(criteriaLines(forward));
    expect(criteriaLines(forward)).toHaveLength(CRITERIA.length);
  });

  it('leaves every other section of the prompt byte-identical', () => {
    // Only the criteria block may differ. A reordering that also perturbed the
    // persona, tool list, or operating rules would be changing the agent's
    // instructions, not just their order.
    const strip = (p: string) => {
      const start = p.indexOf('## Acceptance criteria');
      const after = p.indexOf('## Tools');
      return p.slice(0, start) + p.slice(after);
    };
    expect(strip(buildSystemPrompt(baseCtx([...CRITERIA].reverse()), TOOLS))).toBe(
      strip(buildSystemPrompt(baseCtx(CRITERIA), TOOLS)),
    );
  });

  // NEGATIVE CONTROL: dropping a criterion must be visible. If not, the
  // extraction above is not reading the criteria at all.
  it('control: removing a criterion DOES change what is conveyed', () => {
    const full = buildSystemPrompt(baseCtx(CRITERIA), TOOLS);
    const fewer = buildSystemPrompt(baseCtx(CRITERIA.slice(0, 2)), TOOLS);
    expect(criteriaLines(fewer)).not.toEqual(criteriaLines(full));
  });
});

// ─── 3b. Told the same thing it is graded on ─────────────────────────────────

describe('the criteria the agent is TOLD match the criteria it is GRADED on', () => {
  // Two independent renderers exist: `renderAcceptanceCriteria` builds the
  // system prompt, `renderCriteria` builds the grader prompt. Same input, two
  // code paths — so they can drift, and if they do the agent is instructed on
  // one set and judged against another. Nothing would fail loudly; the run
  // would just be graded unfairly.
  const CRITERIA = ['Handles an empty list', 'Rejects a negative count', 'Returns items in order'];
  const makeCtx = (criteria: unknown[]): RunContext => ({
    runId: 'r',
    taskId: 't',
    agentId: 'a',
    autonomyMode: 'EXECUTE',
    task: { title: 'Task', description: null, acceptanceCriteria: criteria as RunContext['task']['acceptanceCriteria'] },
  });

  /** Every `- ` bullet in a block, as a sorted set. */
  const bullets = (text: string, heading: string) => {
    const start = text.indexOf(heading);
    const rest = text.slice(start).split('\n').slice(1);
    const end = rest.findIndex((l) => l.startsWith('##') || l.trim() === '');
    return rest.slice(0, end === -1 ? undefined : end).filter((l) => l.startsWith('- ')).sort();
  };

  async function graderPrompt(criteria: unknown[]): Promise<string> {
    let captured = '';
    const model: ModelClient = {
      model: 'mock',
      async complete(req): Promise<ModelResponse> {
        captured = req.messages.map((m) => m.content).join('\n');
        return { content: 'PASS fine', toolCalls: [], finishReason: 'stop', usage: { promptTokens: 0, completionTokens: 0, totalTokens: 1 }, model: 'mock' };
      },
      // eslint-disable-next-line require-yield
      async *stream() { throw new Error('unused'); },
    };
    await modelGrader(model, makeCtx(criteria))('done', []);
    return captured;
  }

  it('renders the identical criteria set on both paths', async () => {
    const prompt = buildSystemPrompt(makeCtx(CRITERIA), [{ name: 'read_file', description: 'Read', parameters: {} }]);
    const grader = await graderPrompt(CRITERIA);
    const fromPrompt = bullets(prompt, '## Acceptance criteria');
    const fromGrader = bullets(grader, 'Acceptance criteria:');

    // Non-vacuity first: two empty arrays are equal, and would let a broken
    // extractor pass this and every comparison below it forever.
    expect(fromPrompt).toHaveLength(CRITERIA.length);
    expect(fromGrader).toHaveLength(CRITERIA.length);
    expect(fromGrader).toEqual(fromPrompt);
  });

  it('stays identical when the criteria are reordered', async () => {
    const reversed = [...CRITERIA].reverse();
    const prompt = buildSystemPrompt(makeCtx(reversed), [{ name: 'read_file', description: 'Read', parameters: {} }]);
    const grader = await graderPrompt(reversed);
    expect(bullets(grader, 'Acceptance criteria:')).toEqual(bullets(prompt, '## Acceptance criteria'));
  });

  it('agrees on object-shaped and blank criteria too', async () => {
    // The shapes where two hand-written renderers are most likely to diverge:
    // `{text}` objects, and falsy entries that one path filters and the other
    // might not.
    const mixed = [{ text: 'From an object' }, '', 'A plain string'];
    const prompt = buildSystemPrompt(makeCtx(mixed), [{ name: 'read_file', description: 'Read', parameters: {} }]);
    const grader = await graderPrompt(mixed);
    expect(bullets(grader, 'Acceptance criteria:')).toEqual(bullets(prompt, '## Acceptance criteria'));
  });
});

// ─── 4. Tool registration order ──────────────────────────────────────────────

describe('tool registration order does not change dispatch or advertisement', () => {
  it('a tool advertises the identical schema whatever order it was registered in', () => {
    const forward = defaultTools();
    const backward = [...defaultTools()].reverse();
    const schemaOf = (tools: ReturnType<typeof defaultTools>, name: string) =>
      toModelTool(tools.find((t) => t.name === name)!);

    for (const name of forward.map((t) => t.name)) {
      expect(schemaOf(backward, name)).toEqual(schemaOf(forward, name));
    }
  });

  it('the same call produces the same result whatever order tools were registered', async () => {
    await ctx.sandbox.writeFile('m.ts', 'export const m = 1;\n');
    const call = { id: 'c1', name: 'read_file', arguments: '{"path":"m.ts"}' };

    const forward = await new ToolRunner(defaultTools()).run(call, ctx);
    const backward = await new ToolRunner([...defaultTools()].reverse()).run(call, ctx);

    // durationMs is wall-clock, so compare everything else.
    expect({ ...backward, durationMs: 0 }).toEqual({ ...forward, durationMs: 0 });
  });

  it('registration order does not change which tools exist', () => {
    const forward = new ToolRunner(defaultTools());
    const backward = new ToolRunner([...defaultTools()].reverse());
    expect(backward.list().map((t) => t.name).sort()).toEqual(forward.list().map((t) => t.name).sort());
  });

  // NEGATIVE CONTROL: omitting a tool must be visible to dispatch.
  it('control: removing a tool DOES change dispatch', async () => {
    const without = new ToolRunner(defaultTools().filter((t) => t.name !== 'read_file'));
    const res = await without.run({ id: 'c1', name: 'read_file', arguments: '{"path":"m.ts"}' }, ctx);
    expect(res.ok).toBe(false);
    expect(res.content).toMatch(/unknown tool/i);
  });
});

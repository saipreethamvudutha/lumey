import { afterEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { WorktreeSandbox } from '../agent-runtime/runtime/sandbox/worktreeSandbox';
import type { ModelClient } from '../agent-runtime/runtime/model/types';
import { goalExamples, readExamples } from './goalExamples';

const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

async function check(files: Record<string, string>, checks: object[], answer = 'A') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-examples-'));
  dirs.push(dir);
  for (const [f, c] of Object.entries(files)) await fs.writeFile(path.join(dir, f), c);
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: dir });
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'x');
  const sandbox = await WorktreeSandbox.create({ repoPath: dir, ref: 'HEAD' });
  const asked: string[] = [];
  const model: ModelClient = {
    model: 'm',
    complete: async (q) => {
      asked.push(q.messages[1].content);
      return { content: asked.length === 1 ? JSON.stringify({ checks }) : JSON.stringify({ why: '', answer }), toolCalls: [], finishReason: 'stop', usage, model: 'm' };
    },
    // eslint-disable-next-line require-yield
    async *stream() { throw new Error('not used'); },
  };
  try {
    return { found: await goalExamples({ goal: 'the goal', files: Object.keys(files), sandbox, model, onUsage: async () => undefined }), asked };
  } finally {
    await sandbox.dispose();
  }
}
const ex = (call: string, gives: unknown, setup = '') => ({ setup, call, gives });

describe('goalExamples', () => {
  it('runs examples against named, default and CommonJS exports', async () => {
    const { found, asked } = await check({ 'a.mjs': 'export const twice = (n) => n * 2;', 'b.cjs': 'module.exports = class Box { v = 3; get() { return this.v; } };' }, [ex('twice(2)', 4), ex('b.get()', 3, 'const b = new Box();'), ex('twice(0.1)', 0.2)]);
    expect(found).toEqual({ ran: 3, wrong: [], sure: false });
    expect(asked[0]).toContain('Exported by a.mjs: twice');
    expect(asked[0]).not.toContain('n * 2');
  });

  it('does not compare whole objects, missing values or examples that cannot run', async () => {
    const { found } = await check({ 'a.mjs': 'export class Cart { items = []; add() {} total() { return 0; } }' }, [ex('new Cart()', {}), ex('new Cart().add()', {}), ex('nope(', 1), ex('new Cart().total()', 0)]);
    expect(found).toEqual({ ran: 1, wrong: [], sure: false });
  });

  it('is sure only when several examples, or most of them, disagree', async () => {
    const files = { 'a.mjs': 'export const id = (n) => n;' };
    const same = [ex('id(1)', 1), ex('id(2)', 2)];
    expect((await check(files, [...same, ex('id(3)', 1)])).found).toEqual({ ran: 3, wrong: ['id(3) gives 3, but the goal says 1'], sure: false });
    expect((await check(files, [...same, ex('id(3)', 1), ex('id(4)', 1)])).found).toMatchObject({ ran: 4, sure: true });
    expect((await check(files, [ex('id(3)', 1)])).found).toMatchObject({ ran: 1, sure: true });
    expect((await check(files, [...same, ex('id(3)', 1)], 'B')).found).toEqual({ ran: 2, wrong: [], sure: false });
  });

  it('claims nothing when there is nothing to run', async () => {
    expect((await check({ 'readme.md': '# hi', 'a.test.mjs': 'export const f = () => 1;' }, [])).found).toBeNull();
    expect((await check({ 'a.mjs': 'throw new Error("no");' }, [ex('1', 1)])).found).toBeNull();
    expect((await check({ 'a.mjs': 'export const f = () => 1;' }, [])).found).toBeNull();
  });

  it('is not held up by code that keeps running or prints', async () => {
    const { found } = await check({ 'a.mjs': 'console.log("hi"); setInterval(() => {}, 1000); export const one = () => 1;' }, [ex('one()', 1)]);
    expect(found?.ran).toBe(1);
  });
});

it('reads examples the way small models write them', () => {
  expect(readExamples('{"checks":[{"setup":"const { f } = require(\'./f\'); const x = 1;","call":"f(x);","gives":"{\\"a\\":1}"},{"call":""},null]}')).toEqual([{ setup: 'const x = 1;', call: 'f(x)', gives: { a: 1 } }]);
  expect(readExamples('no idea')).toEqual([]);
});

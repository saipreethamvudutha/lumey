import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { WorktreeSandbox } from '../sandbox/worktreeSandbox';
import {
  readFileTool,
  writeFileTool,
  editFileTool,
  listDirTool,
  grepTool,
  createBashTool,
  defaultTools,
} from './builtins';
import { toModelTool } from './schema';
import { ToolRunner } from './toolRunner';
import type { ToolContext } from './types';

let dir: string;
let ctx: ToolContext;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-tools-'));
  ctx = { sandbox: WorktreeSandbox.forDir(dir, { owned: true }) };
});
afterEach(async () => {
  await ctx.sandbox.dispose();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('read_file / write_file', () => {
  it('writes then reads back', async () => {
    await writeFileTool.handler({ path: 'a.ts', content: 'export const x = 1;' }, ctx);
    const out = await readFileTool.handler({ path: 'a.ts' }, ctx);
    expect(out.content).toBe('export const x = 1;');
  });
});

describe('read_file line ranges', () => {
  const FIVE = 'l1\nl2\nl3\nl4\nl5';
  beforeEach(async () => {
    await ctx.sandbox.writeFile('r.txt', FIVE);
  });

  // The guarantee that keeps samples taken before ranged reads comparable.
  it('is byte-identical to an unranged read when neither bound is given', async () => {
    const out = await readFileTool.handler({ path: 'r.txt' }, ctx);
    expect(out.content).toBe(FIVE);
    expect(out.data).toBeUndefined();
  });

  it('returns an inclusive, 1-indexed range', async () => {
    const out = await readFileTool.handler({ path: 'r.txt', line_start: 2, line_end: 4 }, ctx);
    expect(out.content).toBe('l2\nl3\nl4\n…[lines 2-4 of 5]');
    expect(out.data).toMatchObject({ lineStart: 2, lineEnd: 4, totalLines: 5 });
  });

  it('defaults the open end of a half-open range', async () => {
    expect((await readFileTool.handler({ path: 'r.txt', line_start: 4 }, ctx)).content).toBe('l4\nl5\n…[lines 4-5 of 5]');
    expect((await readFileTool.handler({ path: 'r.txt', line_end: 2 }, ctx)).content).toBe('l1\nl2\n…[lines 1-2 of 5]');
  });

  it('clamps an end past EOF rather than failing the call', async () => {
    const out = await readFileTool.handler({ path: 'r.txt', line_start: 4, line_end: 999 }, ctx);
    expect(out.content).toBe('l4\nl5\n…[lines 4-5 of 5]');
  });

  it('reports the total when the whole range is past EOF', async () => {
    const out = await readFileTool.handler({ path: 'r.txt', line_start: 99 }, ctx);
    expect(out.content).toBe('…[no lines: r.txt has 5]');
    expect(out.data).toMatchObject({ totalLines: 5 });
  });

  it('rejects incoherent bounds so the model can correct itself', async () => {
    await expect(readFileTool.handler({ path: 'r.txt', line_start: 0 }, ctx)).rejects.toThrow(/1-indexed/);
    await expect(readFileTool.handler({ path: 'r.txt', line_start: 4, line_end: 2 }, ctx)).rejects.toThrow(/before line_start/);
  });

  // The actual defect: Groq validates tool calls against the schema we send and
  // rejects the whole request on an unknown property, so the runtime never gets
  // to treat it as data. The parameters must reach the provider.
  it('advertises both bounds in the JSON Schema sent to the provider', () => {
    const params = toModelTool(readFileTool).parameters as {
      properties: Record<string, unknown>;
      additionalProperties: boolean;
    };
    expect(Object.keys(params.properties).sort()).toEqual(['line_end', 'line_start', 'path']);
    expect(params.additionalProperties).toBe(false);
  });
});

describe('edit_file', () => {
  beforeEach(async () => {
    await ctx.sandbox.writeFile('f.ts', 'a = 1; b = 1; c = 2;');
  });

  it('replaces a unique substring', async () => {
    await editFileTool.handler({ path: 'f.ts', find: 'c = 2', replace: 'c = 9' }, ctx);
    expect(await ctx.sandbox.readFile('f.ts')).toBe('a = 1; b = 1; c = 9;');
  });

  it('inserts `$&` and `$1` as they are', async () => {
    await editFileTool.handler({ path: 'f.ts', find: 'c = 2', replace: "c = '$& $1'" }, ctx);
    expect(await ctx.sandbox.readFile('f.ts')).toBe("a = 1; b = 1; c = '$& $1';");
  });

  it('matches across lines in a Windows file and keeps its line endings', async () => {
    await ctx.sandbox.writeFile('w.ts', 'one\r\ntwo\r\nthree\r\n');
    await editFileTool.handler({ path: 'w.ts', find: 'one\ntwo', replace: '1\n2' }, ctx);
    expect(await ctx.sandbox.readFile('w.ts')).toBe('1\r\n2\r\nthree\r\n');
  });

  it('throws when the substring is missing', async () => {
    await expect(editFileTool.handler({ path: 'f.ts', find: 'zzz', replace: 'x' }, ctx)).rejects.toThrow(/not found/);
  });

  it('throws on a non-unique substring unless replaceAll', async () => {
    await expect(editFileTool.handler({ path: 'f.ts', find: '= 1', replace: '= 7' }, ctx)).rejects.toThrow(/not unique/);
    await editFileTool.handler({ path: 'f.ts', find: '= 1', replace: '= 7', replaceAll: true }, ctx);
    expect(await ctx.sandbox.readFile('f.ts')).toBe('a = 7; b = 7; c = 2;');
  });
});

describe('list_dir', () => {
  it('lists entries', async () => {
    await ctx.sandbox.writeFile('one.txt', '');
    await ctx.sandbox.writeFile('two.txt', '');
    const out = await listDirTool.handler({}, ctx);
    expect((out.data as { entries: string[] }).entries.sort()).toEqual(['one.txt', 'two.txt']);
  });
});

describe('grep', () => {
  it('finds matching lines and skips noisy dirs', async () => {
    await ctx.sandbox.writeFile('src/a.ts', 'const TODO = 1;\nconst ok = 2;');
    await ctx.sandbox.writeFile('node_modules/dep/index.js', 'const TODO = 99;');
    const out = await grepTool.handler({ pattern: 'TODO' }, ctx);
    expect(out.content).toContain('src/a.ts:1:');
    expect(out.content).not.toContain('node_modules');
    expect((out.data as { count: number }).count).toBe(1);
  });

  it('throws on an invalid regex', async () => {
    await expect(grepTool.handler({ pattern: '(' }, ctx)).rejects.toThrow(/invalid regex/);
  });
});

describe('bash', () => {
  const bash = createBashTool({ allowedBinaries: ['echo', 'node'] });

  it('runs an allowed command and reports the exit code', async () => {
    const out = await bash.handler({ command: 'echo hello' }, ctx);
    expect(out.content).toContain('exit 0');
    expect(out.content).toContain('hello');
  });

  it('throws when the command is blocked by a guardrail', async () => {
    await expect(bash.handler({ command: 'sudo rm -rf /' }, ctx)).rejects.toThrow(/guardrail|allowlist/);
  });
});

describe('defaultTools', () => {
  it('bundles the six built-in tools', () => {
    expect(defaultTools().map((t) => t.name).sort()).toEqual(
      ['bash', 'edit_file', 'grep', 'list_dir', 'read_file', 'write_file'],
    );
  });
});

describe('grep pattern safety + budgets', () => {
  it('refuses a nested-quantifier (ReDoS) pattern with a clear error', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-grep-redos-'));
    const sandbox = WorktreeSandbox.forDir(dir, { owned: true });
    try {
      await sandbox.writeFile('a.txt', 'aaaa');
      const runner = new ToolRunner(defaultTools());
      const res = await runner.run(
        { id: 'c1', name: 'grep', arguments: JSON.stringify({ pattern: '(a+)+$' }) },
        { sandbox },
      );
      expect(res.ok).toBe(false);
      expect(res.content).toContain('ReDoS');
    } finally {
      await sandbox.dispose();
    }
  });

  it('still matches ordinary patterns', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-grep-ok-'));
    const sandbox = WorktreeSandbox.forDir(dir, { owned: true });
    try {
      await sandbox.writeFile('src/app.ts', 'export function main() {}\n');
      const runner = new ToolRunner(defaultTools());
      const res = await runner.run(
        { id: 'c1', name: 'grep', arguments: JSON.stringify({ pattern: 'function \\w+', path: 'src' }) },
        { sandbox },
      );
      expect(res.ok).toBe(true);
      expect(res.content).toContain('app.ts:1');
    } finally {
      await sandbox.dispose();
    }
  });
});

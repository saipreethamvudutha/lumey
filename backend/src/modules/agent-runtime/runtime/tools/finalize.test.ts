import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { WorktreeSandbox } from '../sandbox/worktreeSandbox';
import { createRunTestsTool, createGitCommitTool, createOpenPrTool } from './finalize';
import { referenceGitProvider } from '../git/referenceProvider';
import type { Sandbox } from '../sandbox/sandbox';
import type { ToolContext } from './types';

const NODE = process.execPath;

/** The identity a run commits under — see GitAuthor in finalize.ts. */
const AGENT = { name: 'Lumey Agent', email: 'agent@lumey.local' } as const;

function git(cwd: string, args: string[]): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const c = spawn('git', args, { cwd, stdio: 'ignore' });
    c.on('error', reject);
    c.on('close', resolve);
  });
}

describe('run_tests', () => {
  let dir: string;
  let ctx: ToolContext;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-rt-'));
    ctx = { sandbox: WorktreeSandbox.forDir(dir, { owned: true }) };
  });
  afterEach(async () => {
    await ctx.sandbox.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('reports PASS for a zero-exit command', async () => {
    const tool = createRunTestsTool();
    const out = await tool.handler({ command: `${NODE} -e "process.exit(0)"` }, ctx);
    expect(out.content).toContain('PASS');
    expect((out.data as { ok: boolean }).ok).toBe(true);
  });

  it('reports FAIL for a non-zero exit', async () => {
    const tool = createRunTestsTool();
    const out = await tool.handler({ command: `${NODE} -e "process.exit(1)"` }, ctx);
    expect(out.content).toContain('FAIL');
    expect((out.data as { ok: boolean }).ok).toBe(false);
  });

  it('blocks a command that violates the guardrail', async () => {
    const tool = createRunTestsTool();
    await expect(tool.handler({ command: 'sudo rm -rf /' }, ctx)).rejects.toThrow(/guardrail|allowlist/);
  });
});

describe('git_commit', () => {
  let repo: string;
  let ctx: ToolContext;

  beforeEach(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-gc-'));
    await git(repo, ['init', '-q']);
    await git(repo, ['config', 'user.email', 't@t.t']);
    await git(repo, ['config', 'user.name', 'T']);
    await fs.writeFile(path.join(repo, 'README.md'), '# repo\n');
    await git(repo, ['add', '.']);
    await git(repo, ['commit', '-qm', 'init']);
    ctx = { sandbox: WorktreeSandbox.forDir(repo, { owned: true }) };
  });
  afterEach(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  it('commits changes onto the run branch and returns the sha', async () => {
    await ctx.sandbox.writeFile('feature.ts', 'export const x = 1;');
    const tool = createGitCommitTool({ branch: 'lumey/run-abc', author: AGENT });
    const out = await tool.handler({ message: 'add feature' }, ctx);
    const data = out.data as { ok: boolean; branch: string; sha: string };
    expect(data.ok).toBe(true);
    expect(data.branch).toBe('lumey/run-abc');
    expect(data.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(out.content).toContain('lumey/run-abc');
  });

  // Attribution is a product guarantee, not a detail: `git log` must name the
  // agent, and must not silently inherit whoever's ~/.gitconfig is on the host.
  it('authors the commit as the agent, not ambient git config', async () => {
    await ctx.sandbox.writeFile('feature.ts', 'export const x = 1;');
    await createGitCommitTool({ branch: 'lumey/run-author', author: AGENT }).handler({ message: 'attributed' }, ctx);
    const who = await ctx.sandbox.exec('git', ['log', '-1', '--format=%an <%ae>|%cn <%ce>']);
    // The repo's own config is `T <t@t.t>` — the agent identity must win.
    expect(who.stdout.trim()).toBe('Lumey Agent <agent@lumey.local>|Lumey Agent <agent@lumey.local>');
  });

  it('does not write the identity into the shared repo config', async () => {
    await ctx.sandbox.writeFile('feature.ts', 'export const x = 1;');
    await createGitCommitTool({ branch: 'lumey/run-cfg', author: AGENT }).handler({ message: 'x' }, ctx);
    const cfg = await ctx.sandbox.exec('git', ['config', '--local', 'user.email']);
    expect(cfg.stdout.trim()).toBe('t@t.t'); // untouched
  });

  it('returns ok:false when there is nothing to commit', async () => {
    const tool = createGitCommitTool({ branch: 'lumey/run-empty', author: AGENT });
    const out = await tool.handler({ message: 'noop' }, ctx);
    expect((out.data as { ok: boolean }).ok).toBe(false);
    expect(out.content).toMatch(/commit failed/);
  });

  it('returns ok:false in a non-git workspace', async () => {
    const plain = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-nogit-'));
    try {
      const out = await createGitCommitTool({ branch: 'b', author: AGENT }).handler({ message: 'm' }, { sandbox: WorktreeSandbox.forDir(plain, { owned: true }) });
      expect((out.data as { ok: boolean }).ok).toBe(false);
    } finally {
      await fs.rm(plain, { recursive: true, force: true });
    }
  });
});

describe('open_pr', () => {
  const noSandbox = { sandbox: {} as unknown as Sandbox } satisfies ToolContext;

  it('opens a PR via the provider and links it to the task', async () => {
    const onOpened = vi.fn().mockResolvedValue(undefined);
    const tool = createOpenPrTool({ provider: referenceGitProvider, branch: 'lumey/run-x', base: 'develop', onOpened });

    const out = await tool.handler({ title: 'My PR', body: 'desc' }, noSandbox);

    expect(out.content).toContain('Opened PR');
    expect(out.content).toContain('develop');
    expect((out.data as { branch: string }).branch).toBe('lumey/run-x');
    expect(onOpened).toHaveBeenCalledWith(
      expect.objectContaining({ branch: 'lumey/run-x', externalId: expect.stringMatching(/^local\/sandbox#/) }),
      expect.objectContaining({ title: 'My PR', base: 'develop' }),
    );
  });

  it('defaults the base branch to main', async () => {
    const tool = createOpenPrTool({ provider: referenceGitProvider, branch: 'b' });
    const out = await tool.handler({ title: 'T' }, noSandbox);
    expect(out.content).toContain('→ main');
  });

  // ── Phase 3: an idempotency check that CANNOT RUN is not a "no" ──
  it('returns the existing PR instead of opening a second one', async () => {
    const provider = { id: 'spy', openPullRequest: vi.fn() };
    const tool = createOpenPrTool({
      provider: provider as never,
      branch: 'b',
      findExisting: async () => ({ externalId: 'x#1', url: 'https://x/1', number: 1, branch: 'b' }),
    });

    const out = await tool.handler({ title: 'T' }, noSandbox);

    expect(out.content).toMatch(/already open/i);
    expect(provider.openPullRequest).not.toHaveBeenCalled();
  });

  it('refuses to open a PR when it cannot confirm whether one already exists', async () => {
    const provider = { id: 'spy', openPullRequest: vi.fn() };
    const tool = createOpenPrTool({
      provider: provider as never,
      branch: 'b',
      findExisting: async () => {
        throw new Error('database unavailable');
      },
    });

    // Swallowing this to `null` would read as "no PR exists" — a claim the
    // lookup never earned — and silently re-enable the duplicate-PR bug the
    // check exists to prevent. Failing is the cheaper error: the refusal
    // reaches the agent as data and it can retry, whereas a second pull
    // request is outward and cannot be un-sent.
    await expect(tool.handler({ title: 'T' }, noSandbox)).rejects.toThrow(/cannot confirm/i);
    expect(provider.openPullRequest).not.toHaveBeenCalled();
  });

  it('still opens a PR when the check runs and finds nothing', async () => {
    const tool = createOpenPrTool({ provider: referenceGitProvider, branch: 'b', findExisting: async () => null });
    const out = await tool.handler({ title: 'T' }, noSandbox);
    expect(out.content).toContain('Opened PR');
  });
});

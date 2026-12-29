import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pinnedGitEnv, runHostGit } from './hostGit';

let base: string;
beforeEach(async () => { base = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-git-')); });
afterEach(() => fs.rm(base, { recursive: true, force: true }));

describe('pinned git directories', () => {
  it('work in a folder so deep that git refuses the full path', async () => {
    const deep = path.join(base, 'd'.repeat(90), 'e'.repeat(Math.max(1, 200 - base.length - 92))); // git can work in it, but not name its git directory
    const repo = path.join(deep, 'repo');
    const tree = path.join(deep, 'tree');
    await fs.mkdir(repo, { recursive: true });
    const git = async (cwd: string, args: string[], env?: Record<string, string>) => {
      const r = await runHostGit(args, { cwd, env });
      expect(r.stderr + r.exitCode).toBe('0');
      return r.stdout.trim();
    };
    await git(repo, ['init', '-q', '-b', 'main']);
    await fs.writeFile(path.join(repo, 'a.txt'), 'a\n');
    const own = { gitDir: path.join(repo, '.git'), commonDir: path.join(repo, '.git') };
    await git(repo, ['add', '-A'], pinnedGitEnv(own, repo));
    await git(repo, ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'one'], pinnedGitEnv(own, repo));
    const added = await runHostGit(['worktree', 'add', '-q', '-b', 'side', tree], { cwd: repo, env: pinnedGitEnv(own, repo) });
    expect(added.exitCode).toBe(0);
    await fs.writeFile(path.join(tree, 'b.txt'), 'b\n');
    const dirs = { gitDir: path.join(repo, '.git', 'worktrees', 'tree'), commonDir: own.commonDir };
    expect(dirs.gitDir.length).toBeGreaterThan(220);
    expect(await git(tree, ['ls-files', '-co'], pinnedGitEnv(dirs, tree))).toBe('b.txt\na.txt');
    await fs.mkdir(path.join(tree, 'sub'));
    expect(await git(path.join(tree, 'sub'), ['rev-parse', '--abbrev-ref', 'HEAD'], pinnedGitEnv(dirs, tree))).toBe('side');
  });
});

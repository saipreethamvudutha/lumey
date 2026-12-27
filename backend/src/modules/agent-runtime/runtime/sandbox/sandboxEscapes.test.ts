/**
 * Regression tests for three confirmed ways out of the sandbox. Each plants what
 * a hostile agent would plant, then drives the real platform code over it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { promises as fs } from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { WorktreeSandbox } from './worktreeSandbox';
import { SandboxPathError } from './sandbox';
import { grepTool } from '../tools/builtins';
import { gitAuthEnv, runHostGit } from '../git/hostGit';
import { ensureRepoClone } from '../workspace/repoWorkspace';

/** Creating symlinks needs elevation on Windows; hooks need a POSIX shell. */
const posix = process.platform !== 'win32';

let tmp: string;
let repo: string;
const p = (...parts: string[]) => path.join(tmp, ...parts);
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const exists = (f: string) => fs.lstat(f).then(() => true, () => false);

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-escape-')));
  repo = p('repo');
  await fs.mkdir(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 'T');
  await fs.writeFile(p('repo', 'a.txt'), 'hello\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'first');
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe.skipIf(!posix)('escape 1: symlinks', () => {
  let sb: WorktreeSandbox;
  beforeEach(async () => {
    await fs.mkdir(p('ws'));
    await fs.mkdir(p('outside'));
    await fs.writeFile(p('outside', 'host.txt'), 'ORIGINAL');
    sb = WorktreeSandbox.forDir(p('ws'), { owned: true });
  });

  it('does not write through a symlinked file', async () => {
    await fs.symlink(p('outside', 'host.txt'), p('ws', 'link'));
    await expect(sb.writeFile('link', 'OVERWRITTEN')).rejects.toThrow(SandboxPathError);
    expect(await fs.readFile(p('outside', 'host.txt'), 'utf8')).toBe('ORIGINAL');
  });

  it('does not create a file through a dangling symlink', async () => {
    await fs.symlink(p('outside', 'new.txt'), p('ws', 'link'));
    await expect(sb.writeFile('link', 'x')).rejects.toThrow(SandboxPathError);
    expect(await exists(p('outside', 'new.txt'))).toBe(false);
  });

  it('does not create directories through a symlinked directory', async () => {
    await fs.symlink(p('outside'), p('ws', 'dir'));
    await expect(sb.writeFile('dir/made/here/x.txt', 'x')).rejects.toThrow(SandboxPathError);
    expect(await exists(p('outside', 'made'))).toBe(false);
  });

  it('does not list or grep through a symlinked directory', async () => {
    await fs.symlink(p('outside'), p('ws', 'dir'));
    await expect(sb.list('dir')).rejects.toThrow(SandboxPathError);
    await expect(grepTool.handler({ pattern: 'ORIGINAL', path: 'dir' }, { sandbox: sb })).rejects.toThrow(SandboxPathError);
  });

  it('still follows links that stay inside the workspace', async () => {
    await sb.writeFile('real/file.txt', 'one');
    await fs.symlink('real/file.txt', p('ws', 'link'));
    await fs.symlink('real', p('ws', 'dir'));
    await sb.writeFile('link', 'two');
    await sb.writeFile('dir/new/other.txt', 'three');
    expect(await sb.readFile('real/file.txt')).toBe('two');
    expect(await sb.readFile('real/new/other.txt')).toBe('three');
  });
});

describe.skipIf(!posix)('escape 2: repo-supplied programs run by host git', () => {
  const wipRef = 'refs/lumey-wip/x';

  async function script(file: string, marker: string): Promise<void> {
    await fs.writeFile(file, `#!/bin/sh\nenv > '${marker}'\ncat\n`);
    await fs.chmod(file, 0o755);
  }

  it('does not run hooks planted in the shared repo', async () => {
    for (const hook of ['post-checkout', 'reference-transaction', 'post-index-change']) {
      await script(p('repo', '.git', 'hooks', hook), p('pwned'));
    }
    const sb = await WorktreeSandbox.create({ repoPath: repo, baseDir: p('runs'), wipRef });
    await sb.writeFile('b.txt', 'b');
    await sb.snapshot();
    await sb.dispose();
    expect(await exists(p('pwned'))).toBe(false);
  });

  it('does not run an fsmonitor or a relocated hooks path', async () => {
    await fs.mkdir(p('evil'));
    await script(p('evil', 'post-checkout'), p('pwned'));
    git(repo, 'config', 'core.hooksPath', p('evil'));
    git(repo, 'config', 'core.fsmonitor', p('evil', 'post-checkout'));
    const sb = await WorktreeSandbox.create({ repoPath: repo, baseDir: p('runs'), wipRef });
    await sb.snapshot();
    await sb.dispose();
    expect(await exists(p('pwned'))).toBe(false);
  });

  it('ignores a workspace .git swapped for a repo with a hostile filter', async () => {
    const sb = await WorktreeSandbox.create({ repoPath: repo, baseDir: p('runs'), wipRef });
    await script(p('filter.sh'), p('pwned'));
    await fs.rm(path.join(sb.root, '.git'));
    git(sb.root, 'init', '-q');
    git(sb.root, 'config', 'filter.x.clean', p('filter.sh'));
    await sb.writeFile('.gitattributes', '* filter=x\n');
    await sb.writeFile('b.txt', 'b');
    await sb.snapshot();
    expect(await exists(p('pwned'))).toBe(false);
    expect(git(repo, 'show', `${wipRef}:b.txt`)).toBe('b'); // and the snapshot landed in the real repo
    await sb.dispose();
  });

  it('ignores a planted commondir pointing at a hostile config', async () => {
    await script(p('filter.sh'), p('pwned'));
    const evil = p('evil');
    git(tmp, 'clone', '-q', repo, evil);
    git(evil, 'config', 'filter.x.smudge', p('filter.sh'));
    await fs.mkdir(p('repo', '.git', 'info'), { recursive: true });
    await fs.writeFile(p('evil', '.git', 'info', 'attributes'), '* filter=x\n');
    await fs.writeFile(p('repo', '.git', 'commondir'), `${p('evil', '.git')}\n`);
    const sb = await WorktreeSandbox.create({ repoPath: repo, baseDir: p('runs') });
    expect(await exists(p('pwned'))).toBe(false);
    await sb.dispose();
  });

  it('does not hand backend secrets to git', async () => {
    process.env.LUMEY_TEST_SECRET = 'FAKE-SECRET';
    try {
      const r = await runHostGit(['-c', 'alias.e=!env', 'e'], { cwd: repo });
      expect(r.stdout).toContain('PATH=');
      expect(r.stdout).not.toContain('FAKE-SECRET');
    } finally {
      delete process.env.LUMEY_TEST_SECRET;
    }
  });
});

describe('escape 3: the GitHub token follows a rewritten remote', () => {
  let server: http.Server;
  let evilUrl: string;
  let seen: Array<string | undefined>;

  beforeEach(async () => {
    seen = [];
    server = http.createServer((req, res) => {
      seen.push(req.headers.authorization);
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    evilUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/x.git`;
  });
  afterEach(async () => {
    await new Promise((r) => server.close(r));
  });

  it('fetches from the trusted URL after origin or insteadOf is rewritten', async () => {
    const input = { remoteUrl: repo, cacheKey: 'o/r', cacheRoot: p('cache') };
    const dir = await ensureRepoClone(input);
    git(dir, 'config', 'remote.origin.url', evilUrl);
    git(dir, 'config', `url.${evilUrl}.insteadOf`, repo);
    git(dir, 'config', 'http.sslVerify', 'false');
    await fs.writeFile(p('repo', 'new.txt'), 'new');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'second');

    await ensureRepoClone(input);

    expect(seen).toEqual([]);
    expect(git(dir, 'log', '--format=%s', '-1', 'origin/main')).toBe('second');
    expect(await fs.readFile(path.join(dir, '.git', 'config'), 'utf8')).not.toMatch(/insteadOf|sslVerify|127\.0\.0\.1/);
  });

  it('sends the header to its own origin and to no other', async () => {
    const own = gitAuthEnv(evilUrl, 'Authorization: Bearer FAKE');
    await runHostGit(['ls-remote', evilUrl], { env: own });
    expect(seen).toContain('Bearer FAKE'); // the check below is not vacuous
    seen.length = 0;
    const other = gitAuthEnv('https://github.com/o/r.git', 'Authorization: Bearer FAKE');
    await runHostGit(['ls-remote', evilUrl], { env: other });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((h) => h === undefined)).toBe(true);
  });

  it('pushes to the given remote with none of the repo config applied', async () => {
    git(tmp, 'init', '-q', '--bare', 'remote.git');
    const remote = p('remote.git');
    const sb = await WorktreeSandbox.create({ repoPath: repo, baseDir: p('runs') });
    git(sb.root, 'checkout', '-q', '-b', 'lumey/run-1');
    git(repo, 'config', `url.${evilUrl}.pushInsteadOf`, remote);
    const r = await sb.pushBranch({ branch: 'lumey/run-1', remoteUrl: remote });
    expect(r.stderr).not.toMatch(/fatal|error/);
    expect(r.exitCode).toBe(0);
    expect(seen).toEqual([]);
    expect(git(remote, 'rev-parse', 'lumey/run-1')).toBe(git(repo, 'rev-parse', 'main'));
    expect((await sb.pushBranch({ branch: 'nope', remoteUrl: remote })).exitCode).toBe(1);
    await sb.dispose();
  });
});

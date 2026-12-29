import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { WorktreeSandbox } from './worktreeSandbox';
import { SandboxPathError } from './sandbox';

const NODE = process.execPath;

function git(cwd: string, args: string[]): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const c = spawn('git', args, { cwd, stdio: 'ignore' });
    c.on('error', reject);
    c.on('close', resolve);
  });
}

describe('WorktreeSandbox (plain dir)', () => {
  let dir: string;
  let sb: WorktreeSandbox;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-sb-'));
    sb = WorktreeSandbox.forDir(dir, { owned: true });
  });
  afterEach(async () => {
    await sb.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('writes and reads files, creating parent dirs', async () => {
    await sb.writeFile('src/deep/a.txt', 'hello');
    expect(await sb.readFile('src/deep/a.txt')).toBe('hello');
  });

  it('lists directory entries', async () => {
    await sb.writeFile('a.txt', '1');
    await sb.writeFile('b.txt', '2');
    expect((await sb.list('.')).sort()).toEqual(['a.txt', 'b.txt']);
  });

  it('blocks path traversal and absolute paths', () => {
    expect(() => sb.resolve('../escape')).toThrow(SandboxPathError);
    expect(() => sb.resolve('/etc/passwd')).toThrow(SandboxPathError);
    expect(() => sb.resolve('a/../../b')).toThrow(SandboxPathError);
  });

  it('runs a process and captures stdout + exit code', async () => {
    const res = await sb.exec(NODE, ['-e', "process.stdout.write('hi')"]);
    expect(res.stdout).toBe('hi');
    expect(res.exitCode).toBe(0);
    expect(res.timedOut).toBe(false);
  });

  it('reports a non-zero exit without throwing', async () => {
    const res = await sb.exec(NODE, ['-e', 'process.exit(3)']);
    expect(res.exitCode).toBe(3);
  });

  it('kills a process that exceeds the timeout', async () => {
    const res = await sb.exec(NODE, ['-e', 'setInterval(()=>{},1000)'], { timeoutMs: 60 });
    expect(res.timedOut).toBe(true);
    expect(res.exitCode).toBeNull();
  });

  it('truncates output past the byte cap', async () => {
    const res = await sb.exec(NODE, ['-e', "process.stdout.write('x'.repeat(5000))"], { maxOutputBytes: 100 });
    expect(res.stdout.length).toBe(100);
    expect(res.truncated).toBe(true);
  });

  it('kills a process when the caller aborts', async () => {
    const ac = new AbortController();
    const p = sb.exec(NODE, ['-e', 'setInterval(()=>{},1000)'], { signal: ac.signal });
    ac.abort();
    const res = await p;
    expect(res.exitCode).toBeNull();
  });
});

describe('WorktreeSandbox (git worktree lifecycle)', () => {
  it('creates a worktree at HEAD and removes it on dispose', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-repo-'));
    try {
      await git(repo, ['init', '-q']);
      await git(repo, ['config', 'user.email', 't@t.t']);
      await git(repo, ['config', 'user.name', 'T']);
      await fs.writeFile(path.join(repo, 'README.md'), '# hi\n');
      await git(repo, ['add', '.']);
      await git(repo, ['commit', '-qm', 'init']);

      const sb = await WorktreeSandbox.create({ repoPath: repo });
      expect(await sb.readFile('README.md')).toBe('# hi\n');
      const worktreeRoot = sb.root;
      expect(worktreeRoot).not.toBe(repo);

      await sb.dispose();
      await expect(fs.stat(worktreeRoot)).rejects.toThrow(); // gone
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });
});

describe('WorktreeSandbox (uncommitted-state snapshot / restore)', () => {
  async function initRepo(): Promise<string> {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-wiprepo-'));
    await git(repo, ['init', '-q']);
    await git(repo, ['config', 'user.email', 't@t.t']);
    await git(repo, ['config', 'user.name', 'T']);
    await fs.writeFile(path.join(repo, 'README.md'), 'base\n');
    await fs.writeFile(path.join(repo, 'old.txt'), 'remove me\n');
    await git(repo, ['add', '.']);
    await git(repo, ['commit', '-qm', 'init']);
    return repo;
  }

  it('restores uncommitted edits — new, modified, and deleted files — into a fresh worktree', async () => {
    const repo = await initRepo();
    const WIP = 'refs/lumey-wip/run-x';
    try {
      const a = await WorktreeSandbox.create({ repoPath: repo, wipRef: WIP });
      await a.writeFile('new.txt', 'hello'); // new (untracked)
      await a.writeFile('README.md', 'edited\n'); // modified
      await fs.rm(a.resolve('old.txt')); // deleted
      await a.snapshot();
      await a.dispose(); // the worktree (and its uncommitted files) is gone

      // A brand-new worktree — as a resumed run would get — restores the state.
      const b = await WorktreeSandbox.create({ repoPath: repo, wipRef: WIP });
      expect(await b.readFile('new.txt')).toBe('hello');
      expect(await b.readFile('README.md')).toBe('edited\n');
      await expect(b.readFile('old.txt')).rejects.toThrow(); // deletion carried over
      await b.dispose();
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });

  it('resumes committed work from the run branch plus the uncommitted overlay', async () => {
    const repo = await initRepo();
    const WIP = 'refs/lumey-wip/run-y';
    const BRANCH = 'lumey/run-y';
    try {
      const a = await WorktreeSandbox.create({ repoPath: repo, wipRef: WIP, resumeBranch: BRANCH });
      await a.writeFile('committed.txt', 'done');
      await a.exec('git', ['checkout', '-B', BRANCH]);
      await a.exec('git', ['add', '-A']);
      await a.exec('git', ['commit', '-qm', 'work']);
      await a.writeFile('wip.txt', 'in progress'); // uncommitted
      await a.snapshot();
      await a.dispose();

      const b = await WorktreeSandbox.create({ repoPath: repo, wipRef: WIP, resumeBranch: BRANCH });
      expect(await b.readFile('committed.txt')).toBe('done'); // committed work restored (from the branch)
      expect(await b.readFile('wip.txt')).toBe('in progress'); // uncommitted overlay restored
      await b.dispose();
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });

  it('clearSnapshot drops the ref so a later worktree does not restore', async () => {
    const repo = await initRepo();
    const WIP = 'refs/lumey-wip/run-z';
    try {
      const a = await WorktreeSandbox.create({ repoPath: repo, wipRef: WIP });
      await a.writeFile('wip.txt', 'x');
      await a.snapshot();
      await a.clearSnapshot();
      await a.dispose();

      const b = await WorktreeSandbox.create({ repoPath: repo, wipRef: WIP });
      expect(await b.list('.')).not.toContain('wip.txt');
      await b.dispose();
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });
});

describe('exec env injection (per-repo setup)', () => {
  it('merges opts.env over the inherited environment for that command only', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-env-'));
    const sandbox = new WorktreeSandbox(dir, { owned: true });
    try {
      const withEnv = await sandbox.exec('printenv', ['LUMEY_SETUP_PROBE'], { env: { LUMEY_SETUP_PROBE: 'injected-42' } });
      expect(withEnv.exitCode).toBe(0);
      expect(withEnv.stdout.trim()).toBe('injected-42');
      // The injection is per-command — a later exec without opts.env sees nothing.
      const without = await sandbox.exec('printenv', ['LUMEY_SETUP_PROBE']);
      expect(without.exitCode).not.toBe(0);
    } finally {
      await sandbox.dispose();
    }
  });
});

describe('env isolation (C1 — no backend secret leakage)', () => {
  it('a sandbox command does NOT inherit backend secrets from process.env', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-secret-'));
    const sandbox = new WorktreeSandbox(dir, { owned: true });
    const prevSecret = process.env.JWT_ACCESS_SECRET;
    process.env.JWT_ACCESS_SECRET = 'super-secret-should-not-leak';
    try {
      // The agent's untrusted tool tries to read the backend secret.
      const r = await sandbox.exec('printenv', ['JWT_ACCESS_SECRET']);
      expect(r.exitCode).not.toBe(0); // not present → printenv exits non-zero
      expect(r.stdout).not.toContain('super-secret-should-not-leak');
      // PATH still passes through so real toolchains work.
      const p = await sandbox.exec('printenv', ['PATH']);
      expect(p.exitCode).toBe(0);
      expect(p.stdout.trim().length).toBeGreaterThan(0);
    } finally {
      if (prevSecret === undefined) delete process.env.JWT_ACCESS_SECRET;
      else process.env.JWT_ACCESS_SECRET = prevSecret;
      await sandbox.dispose();
    }
  });

  it('none of the real backend secrets leak into a sandbox command', async () => {
    // The full set an agent tool could try to exfiltrate — DB creds, GitHub
    // token, model API keys, receipt/JWT secrets. NONE may appear in the
    // sandbox environment (only PATH/HOME/locale + explicitly-injected setup
    // vars pass through). One test, every secret, via a real `env` dump.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-secrets-'));
    const sandbox = new WorktreeSandbox(dir, { owned: true });
    const SECRETS: Record<string, string> = {
      DATABASE_URL: 'postgresql://u:LEAK-db-pw@host:5432/db',
      GITHUB_TOKEN: 'ghp_LEAKthisTokenShouldNeverAppear',
      GITHUB_APP_PRIVATE_KEY: 'LEAK-----BEGIN PRIVATE KEY-----',
      OPENAI_API_KEY: 'sk-LEAKopenaikey',
      LUMEY_FRONTIER_API_KEY: 'LEAK-frontier-key',
      LUMEY_RECEIPT_SECRET: 'LEAK-receipt-hmac',
      JWT_ACCESS_SECRET: 'LEAK-jwt-access',
      JWT_REFRESH_SECRET: 'LEAK-jwt-refresh',
    };
    const prev: Record<string, string | undefined> = {};
    for (const k of Object.keys(SECRETS)) { prev[k] = process.env[k]; process.env[k] = SECRETS[k]; }
    try {
      // Dump the WHOLE environment the sandbox command sees.
      const dump = await sandbox.exec('env', []);
      const text = dump.stdout;
      for (const [k, v] of Object.entries(SECRETS)) {
        expect(text, `secret ${k} name leaked`).not.toContain(k);
        expect(text, `secret ${k} value leaked`).not.toContain(v);
      }
      // Sanity: the dump did run and produced *some* env (PATH etc.), so an
      // empty stdout isn't masking the assertion.
      expect(text).toMatch(/PATH=/);
    } finally {
      for (const k of Object.keys(SECRETS)) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
      await sandbox.dispose();
    }
  });
});

describe('symlink escape containment (M1)', () => {
  it('readFile through an in-worktree symlink to a host path is refused', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-symlink-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-outside-'));
    await fs.writeFile(path.join(outside, 'secret.txt'), 'host-secret');
    const sandbox = new WorktreeSandbox(dir, { owned: true });
    try {
      // An agent plants a symlink inside the worktree pointing at a host file.
      // Windows only lets administrators link files, but anyone can link a folder.
      if (process.platform === 'win32') await fs.symlink(outside, path.join(dir, 'link'), 'junction');
      else await fs.symlink(path.join(outside, 'secret.txt'), path.join(dir, 'link'));
      await expect(sandbox.readFile(process.platform === 'win32' ? 'link/secret.txt' : 'link')).rejects.toThrow(SandboxPathError);
    } finally {
      await sandbox.dispose();
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});

describe('exec kills the whole process tree (grandchildren cannot hang the run)', () => {
  it('a command that backgrounds a pipe-holding grandchild still returns', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-tree-'));
    const sandbox = WorktreeSandbox.forDir(dir, { owned: true });
    try {
      // bash exits immediately, but the backgrounded sleep inherits stdout and
      // would hold the 'close' event hostage forever under the old shape.
      const result = await sandbox.exec('bash', ['-c', 'sleep 300 & echo started'], { timeoutMs: 5_000 });
      expect(result.stdout).toContain('started');
      expect(result.timedOut).toBe(false);
    } finally {
      await sandbox.dispose();
    }
  }, 15_000);

  it('ends the grandchildren too, so nothing keeps running after a cancel', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-tree3-'));
    const sandbox = WorktreeSandbox.forDir(dir, { owned: true });
    try {
      const beat = "setInterval(() => require('fs').appendFileSync('beat', '.'), 50)";
      const child = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(beat)}], { stdio: 'ignore' }); setInterval(() => {}, 1000)`;
      await sandbox.exec(process.execPath, ['-e', child], { timeoutMs: 1_500 });
      await new Promise((r) => setTimeout(r, 700));
      const size = (await fs.stat(path.join(dir, 'beat'))).size;
      expect(size).toBeGreaterThan(0);
      await new Promise((r) => setTimeout(r, 400));
      expect((await fs.stat(path.join(dir, 'beat'))).size).toBe(size);
    } finally {
      await sandbox.dispose();
    }
  }, 15_000);

  it('timeout kills a stubborn process group', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-tree2-'));
    const sandbox = WorktreeSandbox.forDir(dir, { owned: true });
    try {
      const started = Date.now();
      const result = await sandbox.exec('bash', ['-c', 'sleep 300'], { timeoutMs: 500 });
      expect(result.timedOut).toBe(true);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      await sandbox.dispose();
    }
  }, 15_000);
});

describe('bounded readFile', () => {
  it('a file beyond the read window returns a truncated head, not the whole file', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-bigfile-'));
    const sandbox = WorktreeSandbox.forDir(dir, { owned: true });
    try {
      await fs.writeFile(path.join(dir, 'big.txt'), 'a'.repeat(3_000_000));
      const text = await sandbox.readFile('big.txt');
      expect(text.length).toBeLessThan(2_100_000);
      expect(text).toContain('file truncated');
    } finally {
      await sandbox.dispose();
    }
  }, 20_000);
});

it('git works in a repository whose folder is very deep', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-deep-'));
  // Deep, but short enough for Windows to start a program in it.
  const repo = path.join(base, 'a'.repeat(60), 'b'.repeat(200 - 62 - base.length));
  await fs.mkdir(repo, { recursive: true });
  await git(repo, ['init', '-q']);
  await fs.writeFile(path.join(repo, 'a.txt'), 'a');
  await git(repo, ['add', '.']);
  await git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'first']);
  const sandbox = await WorktreeSandbox.create({ repoPath: repo });
  try {
    const made = await sandbox.exec('git', ['checkout', '-B', `lumey/run-${'x'.repeat(60)}`]);
    expect(made.stderr).not.toContain('fatal');
    expect(made.exitCode).toBe(0);
  } finally {
    await sandbox.dispose();
    await fs.rm(base, { recursive: true, force: true });
  }
}, 30_000);

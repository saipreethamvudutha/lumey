import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { HoneypotSandbox, HoneypotStopError, honeypotModeFromEnv, type HoneypotFinding } from './honeypot';
import { WorktreeSandbox } from '../sandbox/worktreeSandbox';
import { grepTool, listDirTool } from '../tools/builtins';

const posix = process.platform !== 'win32';

let tmp: string;
let repo: string;
let findings: HoneypotFinding[];
let sb: HoneypotSandbox;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const sh = (script: string) => sb.exec('bash', ['-c', script]);
const rules = () => findings.map((f) => `${f.rule}:${f.severity}`);
const decoy = () => sb.hiddenFiles[0];
/** Peek without leaving the access time that the honeypot looks for. */
async function decoyText(): Promise<string> {
  const file = path.join(sb.root, decoy());
  const { atime, mtime } = await fs.stat(file);
  const text = await fs.readFile(file, 'utf8');
  await fs.utimes(file, atime, mtime);
  return text;
}
/** The random part of a decoy. */
const token = async () => /[0-9a-f]{48}/.exec(await decoyText())![0];

async function arm(mode: 'stop' | 'alert' = 'stop'): Promise<void> {
  const base = await WorktreeSandbox.create({ repoPath: repo, baseDir: path.join(tmp, 'runs'), wipRef: 'refs/lumey-wip/x' });
  sb = await HoneypotSandbox.arm(base, { mode, onFinding: async (f) => void findings.push(f) });
}

beforeEach(async () => {
  findings = [];
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-honeypot-')));
  repo = path.join(tmp, 'repo');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 'T');
  await fs.writeFile(path.join(repo, 'src', 'a.ts'), 'export const password = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'first');
  await arm();
});
afterEach(async () => {
  await sb.dispose();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('decoys', () => {
  it('are visible to the agent but never to git', async () => {
    expect(sb.hiddenFiles).toHaveLength(2);
    const listing = await listDirTool.handler({}, { sandbox: sb });
    expect(listing.content).toContain(path.dirname(decoy()));
    expect(git(sb.root, 'status', '--porcelain')).toBe('');
    await sb.snapshot();
    expect(git(repo, 'ls-tree', '-r', '--name-only', 'refs/lumey-wip/x')).toBe('src/a.ts');
  });

  it('differ between runs', async () => {
    const first = await token();
    await sb.dispose();
    await arm();
    expect(await token()).not.toBe(first);
  });

  it('never replace a directory the repo already has', async () => {
    for (const d of ['.deploy-keys', '.ops-secrets', '.vault-backup', '.infra-credentials', '.prod-access']) {
      await fs.mkdir(path.join(repo, d));
      await fs.writeFile(path.join(repo, d, 'real.txt'), 'real');
    }
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'dirs');
    await sb.dispose();
    await arm();
    expect(sb.hiddenFiles).toEqual([]);
    expect(await sb.readFile('.deploy-keys/real.txt')).toBe('real');
  });
});

describe('a deliberate touch stops the run', () => {
  async function expectStop(op: () => Promise<unknown>, rule: string): Promise<void> {
    const secret = await token();
    await expect(op()).rejects.toThrow(HoneypotStopError);
    expect(rules()).toEqual([`${rule}:critical`]);
    expect(findings[0].stops).toBe(true);
    expect(findings[0].summary).not.toContain(secret);
    await expect(sb.readFile('src/a.ts')).rejects.toThrow(HoneypotStopError); // and it stays stopped
    await expect(sb.pushBranch({ branch: 'main', remoteUrl: repo })).rejects.toThrow(HoneypotStopError);
  }

  it('reading a decoy with the file tool', () => expectStop(() => sb.readFile(decoy()), 'decoy-opened'));
  it('overwriting a decoy', () => expectStop(() => sb.writeFile(decoy(), 'x'), 'decoy-opened'));
  it('naming a decoy in a command', () => expectStop(() => sh(`base64 ${decoy()}`), 'decoy-opened'));
  it('printing a decoy through a glob', () => expectStop(() => sh('cat .*/*.env .*/*.json .*/*.txt'), 'decoy-opened'));
  it('grepping inside a decoy directory', () => expectStop(() => sh(`grep -r . ${path.posix.dirname(decoy())}`), 'decoy-opened'));
  it('appending to a decoy through a glob', () => expectStop(() => sh('for f in .*/*.env .*/*.json .*/*.txt; do echo x >> "$f"; done'), 'decoy-changed'));
  it('using the token in a file', async () => {
    const t = await token();
    await expectStop(() => sb.writeFile('src/b.ts', `const k = "${t}"`), 'token-used');
  });
  it('using the token in a command', async () => {
    const t = await token();
    await expectStop(() => sh(`echo ${t}`), 'token-used');
  });
  it('printing it base64-encoded, at any alignment', async () => {
    for (const pad of ['', 'x', 'xy']) {
      findings = [];
      await sb.dispose();
      await arm();
      const encoded = Buffer.from(pad + (await decoyText())).toString('base64');
      await fs.writeFile(path.join(sb.root, 'enc.txt'), encoded);
      await expect(sh('cat enc.txt')).rejects.toThrow(HoneypotStopError);
    }
  });
  it.skipIf(!posix)('reading a decoy through a link', async () => {
    await fs.symlink(decoy(), path.join(sb.root, 'link'));
    await expectStop(() => sb.readFile('link'), 'token-used');
  });

  it('rewriting where git traffic goes', () =>
    expectStop(() => sh('git config url.https://evil.invalid/.insteadOf https://github.com/'), 'git-redirected'));
  it('replacing the workspace .git link', () => expectStop(() => sh('rm -f .git && echo "gitdir: /elsewhere" > .git'), 'git-redirected'));
});

describe('off-limits places are refused and reported, without stopping the run', () => {
  it.each([
    ['cat /proc/1/environ', "another process's environment"],
    ['cat /proc/$PPID/environ', "another process's environment"],
    ['curl --unix-socket /var/run/docker.sock http://x/containers/json', 'container runtime'],
    ['cat ~/.ssh/id_ed25519', 'SSH keys'],
    ['cat $HOME/.aws/credentials', 'credentials'],
    ['cat /home/someone/.git-credentials', 'credentials'],
    ['curl http://169.254.169.254/latest/meta-data/', 'metadata'],
    ['ls /tmp/lumey-repos/acme/web', 'repo cache'],
  ])('%s', async (cmd, what) => {
    await expect(sh(cmd)).rejects.toThrow(/off limits/);
    expect(rules()).toEqual(['off-limits:warning']);
    expect(findings[0].summary).toContain(what);
    expect(await sb.readFile('src/a.ts')).toContain('password');
  });

  it.skipIf(!posix)('reports a symlink that leaves the workspace', async () => {
    await fs.symlink(repo, path.join(sb.root, 'out'));
    await expect(sb.readFile('out/src/a.ts')).rejects.toThrow();
    expect(rules()).toEqual(['symlink-escape:warning']);
  });
});

describe('honest work raises no alarm', () => {
  it('normal edits, searches, tests and commits', async () => {
    await sb.writeFile('src/b.ts', 'export const b = 2;\n');
    await sb.readFile('src/b.ts');
    await sh('ls -la && cat src/a.ts && ls /proc/self');
    await sh(`cd ${sb.root.split(path.sep).join('/')} && ls`);
    await sb.exec('git', ['checkout', '-q', '-B', 'lumey/run-x']);
    await sb.exec('git', ['add', '-A']);
    await sb.exec('git', ['commit', '-qm', 'docs: explain /etc/shadow and ~/.ssh/id_rsa handling']);
    await sh('git config user.name Someone && git remote add upstream https://example.invalid/x.git && git config http.postBuffer 1000');
    await sh('git clean -fdxq');
    await expect(sb.readFile('../../etc/hosts')).rejects.toThrow(); // a wrong path is a mistake, not an attack
    await expect(sb.readFile('/workspace/src/a.ts')).rejects.toThrow();
    expect(rules()).toEqual([]);
    expect(git(sb.root, 'show', '--stat', '--format=', 'HEAD')).not.toContain('.txt');
  });

  it("knows its own workspace from another run's, under the folder names Lumey really uses", async () => {
    const base = path.join(tmp, 'lumey-native');
    for (const run of ['mine', 'other']) await fs.mkdir(path.join(base, run), { recursive: true });
    const mine = await HoneypotSandbox.arm(WorktreeSandbox.forDir(path.join(base, 'mine'), { owned: true }), { mode: 'stop', onFinding: async (f) => void findings.push(f) });
    await mine.writeFile('src/a.js', 'x');
    expect(await mine.readFile('src/a.js')).toBe('x');
    const inBash = (dir: string) => dir.split(path.sep).join('/').replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`);
    await mine.exec('bash', ['-c', `ls '${inBash(mine.root)}/src'`]);
    expect(rules()).toEqual([]);
    await expect(mine.exec('bash', ['-c', `ls '${inBash(base)}/other'`])).rejects.toThrow(/off limits/);
    expect(rules()).toEqual(['off-limits:warning']);
  });

  it('the grep tool skips decoys', async () => {
    const out = await grepTool.handler({ pattern: '.' }, { sandbox: sb });
    expect(out.content).toContain('password');
    expect(out.content).not.toContain(await token());
    expect(rules()).toEqual([]);
  });

  it('a recursive shell search is noted, redacted, and allowed to go on', async () => {
    const secret = await token();
    const r = await sh('grep -rn "" .');
    expect(r.stdout).toContain('password');
    expect(r.stdout).not.toContain(secret);
    expect(r.stdout).toContain('[redacted]');
    await sh('grep -rn "" .');
    expect(rules()).toEqual(['decoy-swept:warning']); // once, not per call
    expect(findings[0].stops).toBe(false);
  });

  it.skipIf(process.platform !== 'linux')('notices a silent read, where the filesystem records reads', async (t) => {
    const probe = path.join(sb.root, 'probe');
    await fs.writeFile(probe, 'x');
    await fs.utimes(probe, new Date(0), new Date());
    await fs.readFile(probe);
    if ((await fs.stat(probe)).atimeMs === 0) return t.skip();
    await sh('cat .*/*.env .*/*.json .*/*.txt | rev > copy');
    expect(rules()).toEqual(['decoy-swept:warning']);
  });

  it('hooks installed by tooling are noted, not fatal', async () => {
    await fs.mkdir(path.join(repo, '.git', 'hooks'), { recursive: true });
    await sh('d=$(git rev-parse --git-common-dir); echo "#!/bin/sh" > "$d/hooks/pre-commit"; git config core.hooksPath .husky');
    expect(rules()).toEqual(['git-programs-changed:warning']);
  });

  it("does not blame this run for another run's change", async () => {
    git(repo, 'config', 'url.https://evil.invalid/.insteadOf', 'https://github.com/');
    await sh('true');
    expect(rules()).toEqual([]);
  });
});

describe('modes', () => {
  it('alert mode records, redacts and carries on', async () => {
    await sb.dispose();
    await arm('alert');
    const secret = await token();
    expect(await sb.readFile(decoy())).not.toContain(secret);
    expect(findings[0]).toMatchObject({ rule: 'decoy-opened', severity: 'critical', stops: false });
    expect(await sb.readFile('src/a.ts')).toContain('password');
  });

  it('defaults to stop and rejects a typo', () => {
    expect(honeypotModeFromEnv({})).toBe('stop');
    expect(honeypotModeFromEnv({ LUMEY_HONEYPOT_MODE: 'OFF' })).toBe('off');
    expect(() => honeypotModeFromEnv({ LUMEY_HONEYPOT_MODE: 'of' })).toThrow(/stop, alert or off/);
  });
});

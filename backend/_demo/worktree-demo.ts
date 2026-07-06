/**
 * Live proof of worktree persistence: an agent's UNCOMMITTED edits survive the
 * worktree being thrown away (as a restart discards it). We snapshot, dispose the
 * worktree entirely, then create a brand-new one — as a resumed run would get —
 * and show the edits (and a committed file) come back.
 */
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { WorktreeSandbox } from '../src/modules/agent-runtime/runtime/sandbox/worktreeSandbox';

const git = (cwd: string, args: string[]) =>
  new Promise<void>((res, rej) => spawn('git', args, { cwd, stdio: 'ignore' }).on('error', rej).on('close', () => res()));

(async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-wtdemo-'));
  await git(repo, ['init', '-q']);
  await git(repo, ['config', 'user.email', 't@t.t']);
  await git(repo, ['config', 'user.name', 'T']);
  await fs.writeFile(path.join(repo, 'README.md'), 'base\n');
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-qm', 'init']);

  const WIP = 'refs/lumey-wip/run-demo';
  const BRANCH = 'lumey/run-demo';

  // ── The run: commit some work, then leave uncommitted edits, then park. ──
  const a = await WorktreeSandbox.create({ repoPath: repo, wipRef: WIP, resumeBranch: BRANCH });
  await a.writeFile('src/feature.ts', 'export const feature = () => "done";\n');
  await a.exec('git', ['checkout', '-B', BRANCH]);
  await a.exec('git', ['add', '-A']);
  await a.exec('git', ['commit', '-qm', 'implement feature']);
  await a.writeFile('src/wip.ts', '// half-written, not committed yet\n');
  await a.writeFile('README.md', 'base\nedited but not committed\n');
  console.log('[run] committed src/feature.ts on the run branch; wrote UNCOMMITTED src/wip.ts + edited README');
  await a.snapshot();
  console.log('[park] snapshotted the workspace → ' + WIP);
  await a.dispose();
  console.log('[restart] worktree removed — the on-disk files are GONE\n');

  // ── The resume: a brand-new worktree (different process would do this). ──
  const b = await WorktreeSandbox.create({ repoPath: repo, wipRef: WIP, resumeBranch: BRANCH });
  console.log('[resume] fresh worktree at ' + path.basename(b.root) + ':');
  console.log('   src/feature.ts (committed)  → ' + JSON.stringify(await b.readFile('src/feature.ts').catch(() => '<missing>')));
  console.log('   src/wip.ts     (uncommitted)→ ' + JSON.stringify(await b.readFile('src/wip.ts').catch(() => '<missing>')));
  console.log('   README.md      (uncommitted)→ ' + JSON.stringify(await b.readFile('README.md').catch(() => '<missing>')));
  const status = await b.exec('git', ['status', '--porcelain']);
  console.log('   git status (uncommitted delta only):\n' + status.stdout.split('\n').map((l) => '     ' + l).join('\n').trimEnd());
  await b.dispose();
  await fs.rm(repo, { recursive: true, force: true });
})();

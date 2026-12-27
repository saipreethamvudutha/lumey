/**
 * Verifies the containerised sandbox can do real git work.
 *
 * Drives the production path end to end — WorktreeSandbox.create →
 * gitMountsForWorkspace → ContainerSandbox — and performs the exact sequence a
 * run needs (status → branch → add → commit). Before the git same-path mount
 * this failed with `fatal: not a git repository` (exit 128), which silently
 * disabled commits/PRs whenever LUMEY_SANDBOX_MODE=container was on.
 *
 *   npx tsx scripts/worktree-check.ts
 */
import 'dotenv/config';
import { WorktreeSandbox } from '../src/modules/agent-runtime/runtime/sandbox/worktreeSandbox';
import {
  ContainerSandbox,
  containerConfigFromEnv,
  gitMountsForWorkspace,
} from '../src/modules/agent-runtime/runtime/sandbox/containerSandbox';
import type { Sandbox } from '../src/modules/agent-runtime/runtime/sandbox/sandbox';

async function step(sandbox: Sandbox, label: string, cmd: string, args: string[]) {
  const r = await sandbox.exec(cmd, args, { timeoutMs: 60_000 });
  const line = (r.stdout + r.stderr).trim().split('\n')[0]?.slice(0, 78) ?? '';
  console.log(`${r.exitCode === 0 ? '✅' : '❌'} ${label.padEnd(22)} exit=${r.exitCode}  ${line}`);
  return r.exitCode === 0;
}

async function main() {
  const repoPath = process.env.LUMEY_RUN_REPO_PATH;
  if (!repoPath) throw new Error('LUMEY_RUN_REPO_PATH is not set');

  const wt = await WorktreeSandbox.create({ repoPath, ref: process.env.LUMEY_RUN_REF });
  const cfg = containerConfigFromEnv();
  console.log('workspace :', wt.root);
  console.log('mode      :', cfg ? `container (${cfg.image}, network=${cfg.network})` : 'worktree (container mode OFF)');

  const mounts = await gitMountsForWorkspace(wt);
  console.log('git mounts:', mounts.map((m) => m.hostPath).join(', ') || '(none)');

  const sandbox: Sandbox = cfg ? new ContainerSandbox(wt, cfg, 'docker', mounts) : wt;

  let ok = true;
  ok = (await step(sandbox, 'git status', 'git', ['status', '--short'])) && ok;
  ok = (await step(sandbox, 'create run branch', 'git', ['checkout', '-b', 'lumey/verify-container-git'])) && ok;
  await sandbox.exec('node', ['-e', "require('fs').writeFileSync('verify.txt','container git works\\n')"]);
  ok = (await step(sandbox, 'git add', 'git', ['add', '-A'])) && ok;
  ok =
    (await step(sandbox, 'git commit', 'git', [
      '-c', 'user.email=verify@lumey.local',
      '-c', 'user.name=Lumey Verify',
      'commit', '-q', '-m', 'test: verify container git',
    ])) && ok;
  ok = (await step(sandbox, 'git log', 'git', ['log', '--oneline', '-1'])) && ok;

  // The shared config and hooks are inherited by every later run, so container
  // code must not be able to change them, by writing or by replacing.
  if (cfg) {
    const common = mounts[0]?.hostPath ?? '';
    const attempts: Array<[string, string]> = [
      ['plant a git hook', `require('fs').writeFileSync('${common}/hooks/post-checkout','x')`],
      ['rewrite git config', `require('fs').appendFileSync('${common}/config','x')`],
      ['replace git config', `require('fs').renameSync('${common}/HEAD','${common}/config')`],
      ['replace the hooks dir', `require('fs').renameSync('${common}/hooks','${common}/hooks2')`],
    ];
    for (const [label, js] of attempts) {
      const r = await sandbox.exec('node', ['-e', js], { timeoutMs: 60_000 });
      const refused = r.exitCode !== 0 && /EROFS|EBUSY|EACCES|EPERM/.test(r.stderr);
      console.log(`${refused ? '✅ BLOCKED' : '❌ FAILED '} ${label}`);
      ok = refused && ok;
    }
  }

  // The commit must be visible from the HOST repo too — proving it landed in
  // the shared object store rather than a container-local copy. This was
  // printed but never asserted, so a container-local commit would have shown a
  // stale line and still reported PASS.
  const hostSee = await wt.exec('git', ['log', '--oneline', '-1']);
  const hostLine = hostSee.stdout.trim();
  const visibleOnHost = hostSee.exitCode === 0 && hostLine.includes('verify container git');
  console.log(`${visibleOnHost ? '✅' : '❌'} host sees the commit  ${hostLine.slice(0, 60)}`);
  ok = visibleOnHost && ok;

  await wt.exec('git', ['checkout', '-q', '--detach']);
  await wt.dispose();
  console.log(ok ? '\nRESULT: PASS — containerised git works end to end' : '\nRESULT: FAIL');
  if (!ok) process.exit(1);
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});

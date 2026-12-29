/**
 * Where a run's work happens: which repository, which isolated copy of it, which
 * sandbox around that copy, and who its commits and pull requests come from.
 */
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import prisma from '../../../../config/database';
import { logger } from '../../../../lib/logger';
import { resolveRunRepoConfig } from '../../../../services/runRepoConfig.service';
import { runBranch, wipRefForRun } from '../../runRefs';
import type { RunContext } from '../../runtimeAdapter';
import type { GitProvider } from '../git/gitProvider';
import { createInstallationTokenSource, type InstallationTokenSource } from '../git/githubAppAuth';
import { createGitHubProvider } from '../git/githubProvider';
import type { PushInput } from '../git/hostGit';
import { ContainerSandbox, assertContainerRuntime, containerConfigFromEnv, gitMountsForWorkspace } from '../sandbox/containerSandbox';
import type { Sandbox } from '../sandbox/sandbox';
import { WorktreeSandbox } from '../sandbox/worktreeSandbox';
import type { GitAuthor } from '../tools/finalize';
import { ensureRepoClone } from './repoWorkspace';

/** Used when a project has no GitHub repository: says so, instead of reporting a pull request that does not exist. */
const noRepository: GitProvider = {
  id: 'none',
  async openPullRequest({ branch }) {
    throw new Error(`No pull request was opened: this project is not connected to a GitHub repository. The work is saved on branch ${branch}. Do not try again. Finish and say so in your summary.`);
  },
};

async function tempDirSandbox(): Promise<Sandbox> {
  const base = path.join(os.tmpdir(), 'lumey-native');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'run-'));
  return WorktreeSandbox.forDir(dir, { owned: true });
}

/**
 * The run workspace, in priority order:
 *   1. the task's **project repo** — cloned once into a per-project cache, then
 *      worktreed from `origin/<defaultBranch>` (needs `LUMEY_GITHUB_TOKEN`);
 *   2. a `LUMEY_RUN_REPO_PATH` local repo (single-repo override);
 *   3. a fresh temp dir (no repo configured).
 */

/**
 * Wrap a worktree sandbox in the hardened container sandbox when the deployment
 * has opted into it (`LUMEY_SANDBOX_MODE=container`). Fail-closed: if container
 * mode is requested but the runtime isn't usable, this throws — an untrusted run
 * never silently downgrades to the weaker (host-process) isolation. Without the
 * opt-in it's a no-op and the worktree sandbox is returned unchanged.
 */
export async function hardenSandbox(base: Sandbox): Promise<Sandbox> {
  const cfg = containerConfigFromEnv();
  if (!cfg) return base;
  await assertContainerRuntime(base);
  // A worktree's `.git` is a file holding an absolute HOST path; without the
  // repository git dir mounted at that same path, every in-container git call
  // fails with `not a git repository` and the run can never commit or open a
  // PR. Resolve it on the host, before wrapping.
  const gitMounts = await gitMountsForWorkspace(base);
  logger.info(
    { image: cfg.image, network: cfg.network, gitMounts: gitMounts.map((m) => m.hostPath) },
    '[agent-runtime] container isolation enabled for this run',
  );
  return new ContainerSandbox(base, cfg, 'docker', gitMounts);
}

export async function repoAwareSandbox(ctx: RunContext): Promise<Sandbox> {
  // Durable worktree state: the run's uncommitted edits are snapshotted to
  // `wipRef` at park points and restored here on resume; `resumeBranch` is the
  // run's commit branch, checked out first so committed history continues.
  const wip = { wipRef: wipRefForRun(ctx.runId), resumeBranch: runBranch(ctx.runId) };
  const cfg = await resolveRunRepoConfig(ctx.taskId);
  if (cfg) {
    const token = await resolveGitHubToken(cfg.owner, cfg.repo);
    if (token) {
      const repoPath = await ensureRepoClone({
        remoteUrl: `https://github.com/${cfg.owner}/${cfg.repo}.git`,
        cacheKey: `${cfg.owner}/${cfg.repo}`,
        authHeader: `Authorization: Bearer ${token}`,
      });
      const worktree = await WorktreeSandbox.create({ repoPath, ref: `origin/${cfg.baseBranch}`, ...wip });
      // Harden BEFORE setup so the setup commands run inside the container too.
      const sandbox = await hardenSandbox(worktree);
      await runSandboxSetup(sandbox, cfg.setupCommands, cfg.setupEnvRefs);
      return sandbox;
    }
  }
  const repoPath = process.env.LUMEY_RUN_REPO_PATH;
  if (repoPath) return hardenSandbox(await WorktreeSandbox.create({ repoPath, ref: process.env.LUMEY_RUN_REF, ...wip }));
  return hardenSandbox(await tempDirSandbox());
}

/**
 * Per-repo setup (competitive PR-C): run the project's configured setup
 * commands in the fresh worktree before the agent's first step, so real
 * repos have their dependencies installed and their tests runnable. Commands
 * are shell-free argv strings through the sandbox's bounded exec (same
 * discipline as agent tools); env values are resolved from the BACKEND
 * HOST's environment by name — secrets never live in the database. A failed
 * setup fails the run loudly with the command + exit code, because an agent
 * flailing in a half-set-up repo wastes tokens and trust.
 */
export async function runSandboxSetup(
  sandbox: Sandbox,
  setupCommands: readonly string[] | undefined,
  setupEnvRefs: Record<string, string> | undefined,
): Promise<void> {
  if (!setupCommands?.length) return;
  const env: Record<string, string> = {};
  for (const [inner, hostName] of Object.entries(setupEnvRefs ?? {})) {
    // SECURITY (H1): a project admin controls setupEnvRefs, so the referenced
    // host var MUST be operator-blessed — only names under the LUMEY_SETUP_
    // prefix are resolvable. Without this a project admin could map
    // JWT_ACCESS_SECRET / DATABASE_URL / LUMEY_GITHUB_TOKEN into a setup command
    // and exfiltrate it. Deployment operators expose repo secrets as
    // LUMEY_SETUP_<NAME> env vars on the host.
    if (!hostName.startsWith('LUMEY_SETUP_')) {
      logger.warn({ inner, hostName }, '[agent-runtime] setup env ref rejected — only LUMEY_SETUP_* host vars are allowed');
      continue;
    }
    const value = process.env[hostName];
    if (value) env[inner] = value;
    else logger.warn({ inner, hostName }, '[agent-runtime] setup env ref not set on this host — skipped');
  }
  for (const raw of setupCommands) {
    const argv = raw.trim().split(/\s+/);
    if (!argv[0]) continue;
    const result = await sandbox.exec(argv[0], argv.slice(1), { env, timeoutMs: 600_000, maxOutputBytes: 200_000 });
    if (result.exitCode !== 0) {
      throw new Error(`sandbox setup failed: \`${raw}\` exited ${result.exitCode}: ${result.stderr.slice(0, 400)}`);
    }
    logger.info({ command: raw }, '[agent-runtime] sandbox setup command ok');
  }
}

/** Lazily build the GitHub App token source from env (once). */
let appTokenSource: InstallationTokenSource | null | undefined;
function getAppTokenSource(): InstallationTokenSource | null {
  if (appTokenSource !== undefined) return appTokenSource;
  const appId = process.env.LUMEY_GITHUB_APP_ID;
  const pem = process.env.LUMEY_GITHUB_APP_PRIVATE_KEY;
  appTokenSource = appId && pem ? createInstallationTokenSource({ appId, privateKey: pem.replace(/\\n/g, '\n') }) : null;
  return appTokenSource;
}

/** Prefer a short-lived GitHub App installation token; fall back to a PAT. */
export async function resolveGitHubToken(owner: string, repo: string): Promise<string | null> {
  const source = getAppTokenSource();
  if (source) {
    try {
      return await source.getInstallationToken(owner, repo);
    } catch (err) {
      logger.warn({ err, owner, repo }, '[agent-runtime] GitHub App token failed; falling back to PAT');
    }
  }
  return process.env.LUMEY_GITHUB_TOKEN ?? null;
}

/**
 * Pick the GitProvider + PR base for a run. The real `github` one is used when
 * the task's project has a GitHub integration (repo identity) AND a token is
 * configured (`LUMEY_GITHUB_TOKEN`, a deployment secret); the base branch comes
 * from the project's `defaultBranch`. Otherwise opening a pull request
 * fails with a message that says why. `LUMEY_GITHUB_REPO`/`LUMEY_PR_BASE`
 * remain a single-repo override for deployments without per-project config.
 */
/**
 * The identity a run's commits are authored by: the agent's own user record,
 * so `git log` answers "which agent wrote this" the same way the audit trail
 * does. A deployment can pin a fixed identity with `LUMEY_GIT_AUTHOR_NAME` /
 * `LUMEY_GIT_AUTHOR_EMAIL` (useful when commits must match a bot account a
 * forge already trusts). Falls back to a stable synthetic identity rather than
 * throwing — a lookup failure must not cost a run its completed work.
 */
export async function resolveGitAuthor(agentId: string): Promise<GitAuthor> {
  const envName = process.env.LUMEY_GIT_AUTHOR_NAME?.trim();
  const envEmail = process.env.LUMEY_GIT_AUTHOR_EMAIL?.trim();
  if (envName && envEmail) return { name: envName, email: envEmail };

  // try/catch, not `.catch()`: a lookup can fail *synchronously* too (a client
  // that isn't wired yet). Identity resolution must never be able to fail a run
  // that has already done its work.
  let agent: { name: string | null; email: string | null } | null = null;
  try {
    agent = await prisma.user.findUnique({
      where: { id: agentId },
      select: { name: true, email: true },
    });
  } catch {
    agent = null;
  }

  return {
    name: envName || agent?.name || 'Lumey Agent',
    email: envEmail || agent?.email || `agent-${agentId}@lumey.local`,
  };
}

export async function resolveGitProviderAndBase(ctx: RunContext, sandbox: Sandbox): Promise<{ provider: GitProvider; base?: string }> {
  const push = async (input: PushInput) => {
    if (!sandbox.pushBranch) throw new Error('this workspace cannot push a branch');
    return sandbox.pushBranch(input);
  };

  const cfg = await resolveRunRepoConfig(ctx.taskId);
  if (cfg) {
    const token = await resolveGitHubToken(cfg.owner, cfg.repo);
    if (token) {
      return { provider: createGitHubProvider({ push, token, owner: cfg.owner, repo: cfg.repo }), base: cfg.baseBranch };
    }
  }
  const envRepo = process.env.LUMEY_GITHUB_REPO;
  const envToken = process.env.LUMEY_GITHUB_TOKEN;
  if (envRepo && envRepo.includes('/') && envToken) {
    const [owner, name] = envRepo.split('/');
    return { provider: createGitHubProvider({ push, token: envToken, owner, repo: name }), base: process.env.LUMEY_PR_BASE };
  }
  return { provider: noRepository, base: process.env.LUMEY_PR_BASE };
}

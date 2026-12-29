/**
 * Workspace clone cache — give each run a fresh worktree of the project's repo
 * without re-cloning every time. A bare-ish clone lives once per repo under a
 * cache root; each run fetches the latest and the WorktreeSandbox checks out a
 * detached worktree from `origin/<branch>`. This retires the single-repo
 * `LUMEY_RUN_REPO_PATH` bridge for real project repos.
 *
 * Auth (for private repos) is supplied per-command through the environment, so a
 * token is **never persisted** into the clone's `.git/config`, never on argv, and
 * is scoped to the remote's own origin. It is redacted from surfaced git output.
 *
 * The clone outlives any one run and agents can write to it, so its config is
 * not trusted: it is rebuilt from `remoteUrl` before every authenticated fetch.
 */
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { logger } from '../../../../lib/logger';
import { GIT_NETWORK_TIMEOUT_MS, gitAuthEnv, ownGitDirs, pinnedGitEnv, runHostGit } from '../git/hostGit';

export interface EnsureCloneInput {
  /** Tokenless remote URL, or a local path/file:// (tests). */
  readonly remoteUrl: string;
  /** Cache identity, e.g. `owner/repo`. */
  readonly cacheKey: string;
  /** Cache root dir. Default `<tmp>/lumey-repos`. */
  readonly cacheRoot?: string;
  /** `Authorization: Bearer <token>`-style header, sent only to the remote's origin (not persisted). */
  readonly authHeader?: string;
}

/** Restrict a cache key to safe path segments (no traversal). */
function safeSegments(key: string): string[] {
  return key
    .split('/')
    .map((s) => s.replace(/[^a-zA-Z0-9._-]/g, '_'))
    .filter((s) => s && s !== '.' && s !== '..');
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Replace the clone's config with a freshly generated one, so nothing an earlier
 * run left there (a rewritten remote, a proxy, disabled TLS checks, a filter
 * program) applies to a fetch that carries a token.
 */
async function resetCloneConfig(dir: string, remoteUrl: string): Promise<void> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-gitconfig-'));
  try {
    // `git init` picks the right platform settings (symlinks, ignorecase, …).
    const init = await runHostGit(['init', '-q', '--template=', tmp]);
    const remote = await runHostGit(['remote', 'add', 'origin', remoteUrl], { cwd: tmp });
    if (init.exitCode !== 0 || remote.exitCode !== 0) throw new Error('could not generate a clean git config');
    const clean = await fs.readFile(path.join(tmp, '.git', 'config'), 'utf8');
    const target = path.join(dir, '.git', 'config');
    if ((await fs.readFile(target, 'utf8').catch(() => null)) === clean) return;
    logger.info({ dir }, '[repo-workspace] clone config differed from a clean one; reset');
    // Write-then-rename: atomic for concurrent runs, and replaces a planted
    // symlink rather than writing through it.
    const staged = `${target}.lumey-${path.basename(tmp)}`;
    await fs.writeFile(staged, clean, { flag: 'wx' });
    await fs.rename(staged, target);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * The cache path a repo clone lives at (whether or not it exists yet) — the
 * same computation `ensureRepoClone` uses. Lets platform services (e.g. run
 * rollback) locate an existing clone WITHOUT cloning or fetching.
 */
export function repoClonePath(cacheKey: string, cacheRoot?: string): string {
  const root = cacheRoot ?? path.join(os.tmpdir(), 'lumey-repos');
  const segments = safeSegments(cacheKey);
  if (segments.length === 0) throw new Error('repoClonePath: invalid cacheKey');
  return path.join(root, ...segments);
}

/**
 * Ensure a current local clone of the repo exists in the cache; return its path.
 * Clones if absent, fetches if present. The returned path is suitable for
 * `WorktreeSandbox.create({ repoPath, ref: 'origin/<branch>' })`.
 */
export async function ensureRepoClone(input: EnsureCloneInput): Promise<string> {
  const cacheRoot = input.cacheRoot ?? path.join(os.tmpdir(), 'lumey-repos');
  const segments = safeSegments(input.cacheKey);
  if (segments.length === 0) throw new Error('ensureRepoClone: invalid cacheKey');
  const dir = path.join(cacheRoot, ...segments);
  const redact = (s: string): string => (input.authHeader ? s.split(input.authHeader).join('***') : s);

  const auth = gitAuthEnv(input.remoteUrl, input.authHeader);

  if (await pathExists(path.join(dir, '.git'))) {
    const dirs = await ownGitDirs(dir);
    if (!dirs) throw new Error('git fetch failed: the cached clone has no .git directory');
    await resetCloneConfig(dir, input.remoteUrl);
    const r = await runHostGit(['fetch', '--prune', 'origin'], {
      cwd: dir,
      env: { ...pinnedGitEnv(dirs), ...auth },
      timeoutMs: GIT_NETWORK_TIMEOUT_MS,
    });
    if (r.exitCode !== 0) throw new Error(`git fetch failed: ${redact(r.stderr || r.stdout)}`);
    return dir;
  }

  await fs.mkdir(path.dirname(dir), { recursive: true });
  const r = await runHostGit(['clone', input.remoteUrl, dir], { env: auth, timeoutMs: GIT_NETWORK_TIMEOUT_MS });
  if (r.exitCode !== 0) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw new Error(`git clone failed: ${redact(r.stderr || r.stdout)}`);
  }
  return dir;
}

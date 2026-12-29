/**
 * Host git — the only way platform code should run git OUTSIDE a sandbox.
 *
 * The platform runs git as its own user, against repositories an agent has been
 * working in. Git executes programs named by the repository itself (hooks,
 * fsmonitor, filters), so "run git on a repo an agent could write to" means "run
 * the agent's code with the backend's privileges" unless that is prevented. Two
 * independent controls:
 *
 *   - **Nothing repo-supplied is executed**: hooks and fsmonitor are disabled on
 *     every invocation, whatever the repo's config says.
 *   - **Nothing worth stealing is inherited**: git gets an allowlisted env, never
 *     the backend's `process.env` (JWT secret, DATABASE_URL, provider keys).
 *
 * These stack on the container's read-only mount of `.git/config` and `hooks/`
 * (see `gitMountsForWorkspace`); neither relies on the other holding.
 */
import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import type { ExecResult } from '../sandbox/sandbox';

/** A stale index.lock or a credential prompt must not hang a run forever. */
const GIT_TIMEOUT_MS = 120_000;
/** Clone/fetch/push move real data, so they get longer than plumbing calls. */
export const GIT_NETWORK_TIMEOUT_MS = 600_000;

const HOST_GIT_CONFIG: readonly string[] = [
  '-c', `core.hooksPath=${os.devNull}`,
  '-c', 'core.fsmonitor=false',
  // Git for Windows rewrites line endings by default; agents must see and save the real bytes.
  '-c', 'core.autocrlf=false',
  // Windows stops at 260 characters otherwise, and a workspace in a deep folder gets there.
  '-c', 'core.longpaths=true',
  '-c', 'protocol.ext.allow=never',
  // An agent can create a nested repo with its own config; don't descend into it.
  '-c', 'submodule.recurse=false',
  '-c', 'diff.ignoreSubmodules=all',
];

/** Binaries, home, locale, plus the proxy/CA settings a network fetch may need. */
const HOST_GIT_ENV_ALLOWLIST: readonly string[] = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'GIT_SSL_CAINFO', 'GIT_SSL_CAPATH',
  // Windows needs these to locate system DLLs and the user profile.
  'SYSTEMROOT', 'SystemRoot', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP', 'APPDATA', 'PROGRAMDATA',
];

function hostGitEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of HOST_GIT_ENV_ALLOWLIST) {
    const v = process.env[key];
    if (v) env[key] = v;
  }
  return { ...env, GIT_TERMINAL_PROMPT: '0', ...extra };
}

export interface HostGitOptions {
  /** Directory to run in (`git -C`). */
  readonly cwd?: string;
  /** Extra env for this call, e.g. an auth header from {@link gitAuthEnv}. */
  readonly env?: Record<string, string>;
  readonly timeoutMs?: number;
  /** Text for git's stdin. */
  readonly input?: string;
}

/**
 * Credentials for one git call, passed by ENV so they never reach argv (`ps`) or
 * the repo's config, and scoped to the remote's own origin so a rewritten remote
 * URL cannot redirect them to another host.
 */
export function gitAuthEnv(remoteUrl: string, header: string | undefined): Record<string, string> {
  if (!header) return {};
  let origin: string;
  try {
    const url = new URL(remoteUrl);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return {};
    origin = url.origin;
  } catch {
    return {}; // a local path needs no credentials
  }
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${origin}/.extraheader`,
    GIT_CONFIG_VALUE_0: header,
  };
}

/** Run git on the host with the controls above. Resolves on a non-zero exit. */
export async function runHostGit(args: readonly string[], opts: HostGitOptions = {}): Promise<ExecResult> {
  const first = await spawnGit(args, opts);
  // Short of memory, Windows ends a program before its first line runs. It did nothing, so trying again is safe.
  if (first.exitCode === null || first.exitCode < WINDOWS_COULD_NOT_START || first.stdout || first.stderr) return first;
  await new Promise((r) => setTimeout(r, 500));
  const again = await spawnGit(args, opts);
  if (again.exitCode !== null && again.exitCode >= WINDOWS_COULD_NOT_START && !again.stderr) {
    return { ...again, stderr: 'Windows could not start git. The computer may be out of memory: close some programs and try again.' };
  }
  return again;
}

/** STATUS_DLL_INIT_FAILED and its neighbours: the program never got to run. */
const WINDOWS_COULD_NOT_START = 0xc0000000;

/** Git for Windows refuses a GIT_DIR of about 220 characters or more, whatever core.longpaths says. */
const LONG_GIT_DIR = 200;

/** The same directories, written relative to where git runs when their full path is too long for it. */
function shortGitDirs(env: Record<string, string>, cwd = process.cwd()): Record<string, string> {
  const out = { ...env };
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR']) {
    const full = out[key];
    if (!full || full.length < LONG_GIT_DIR || !path.isAbsolute(full)) continue;
    const near = path.relative(path.resolve(cwd), full) || '.';
    if (near.length < full.length) out[key] = near.replace(/\\/g, '/');
  }
  return out;
}

function spawnGit(args: readonly string[], opts: HostGitOptions): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const argv = [...(opts.cwd ? ['-C', opts.cwd] : []), ...HOST_GIT_CONFIG, ...args];
    const child = spawn('git', argv, { shell: false, env: hostGitEnv(shortGitDirs(opts.env ?? {}, opts.cwd)) });
    child.stdin?.on('error', () => undefined); // git may exit without reading it
    child.stdin?.end(opts.input ?? '');
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, opts.timeoutMs ?? GIT_TIMEOUT_MS);
    child.stdout?.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
    child.stderr?.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: timedOut ? null : code, timedOut, truncated: false });
    });
  });
}

/** The git directories platform code should use, resolved before an agent ran. */
export interface GitDirs {
  readonly gitDir: string;
  readonly commonDir: string;
}

/**
 * Pin git to known directories. Without this git discovers them from files the
 * agent can rewrite (`<workspace>/.git`, `<gitdir>/commondir`), and could be led
 * to a different repository whose config names programs to run.
 */
export function pinnedGitEnv(dirs: GitDirs, workTree?: string): Record<string, string> {
  return {
    GIT_DIR: dirs.gitDir,
    GIT_COMMON_DIR: dirs.commonDir,
    ...(workTree ? { GIT_WORK_TREE: workTree } : {}),
  };
}

/** The git dirs of an ordinary checkout, or null when `.git` is not a real directory. */
export async function ownGitDirs(repoPath: string): Promise<GitDirs | null> {
  const dir = path.join(path.resolve(repoPath), '.git');
  const stat = await fs.lstat(dir).catch(() => null);
  return stat?.isDirectory() ? { gitDir: dir, commonDir: dir } : null;
}

export interface PushInput {
  readonly branch: string;
  /** Credential-free remote URL. */
  readonly remoteUrl: string;
  /** Full `Authorization: …` header; scoped to the remote's origin. */
  readonly authHeader?: string;
}

/**
 * Push a branch without letting the source repository's config take part.
 *
 * The push carries a write token, and repo config can redirect a push
 * (`url.*.insteadOf`), route it through a proxy, or turn off TLS checks. So it
 * runs from an empty throwaway repo that only borrows the source's objects.
 */
export async function pushBranchIsolated(dirs: GitDirs, input: PushInput): Promise<ExecResult> {
  const tip = await runHostGit(['rev-parse', '--verify', '--quiet', `refs/heads/${input.branch}^{commit}`], {
    env: pinnedGitEnv(dirs),
  });
  const sha = tip.stdout.trim();
  if (tip.exitCode !== 0 || !sha) return { ...tip, exitCode: 1, stderr: `branch ${input.branch} does not exist` };

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-push-'));
  try {
    const init = await runHostGit(['init', '-q', '--bare', '--template=', tmp]);
    if (init.exitCode !== 0) return init;
    // A shallow source needs its boundary list. Only a regular file: a planted
    // symlink would have git echo some other file's contents in its error.
    const shallow = path.join(dirs.commonDir, 'shallow');
    if ((await fs.lstat(shallow).catch(() => null))?.isFile()) await fs.copyFile(shallow, path.join(tmp, 'shallow'));
    return await runHostGit(['push', input.remoteUrl, `${sha}:refs/heads/${input.branch}`], {
      env: {
        GIT_DIR: tmp,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(dirs.commonDir, 'objects'),
        ...gitAuthEnv(input.remoteUrl, input.authHeader),
      },
      timeoutMs: GIT_NETWORK_TIMEOUT_MS,
    });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

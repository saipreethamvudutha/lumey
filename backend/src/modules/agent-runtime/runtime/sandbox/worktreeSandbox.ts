/**
 * WorktreeSandbox — the local-dev Sandbox: a git worktree (or a plain temp dir)
 * with path-guarded fs and bounded, shell-free exec.
 *
 * A git worktree gives each run its own checkout of the repo at a ref, sharing
 * the object store but isolated on disk — cheap to create, cheap to throw away.
 * For non-git workspaces and tests, `forDir` wraps a plain directory with the
 * same guarantees.
 *
 * ISOLATION POSTURE (read this before pointing an untrusted repo at it):
 * this layer guarantees **path containment** (no path escapes `root`) and
 * **bounded, minimal-env exec** (timeout, output cap, process-group kill, no
 * inherited secrets, no implicit shell). That is the correct boundary for
 * *trusted* execution — a repo and model your deployment vets. It does NOT
 * confine the network, host memory/CPU, or kernel capabilities: a command runs
 * as an ordinary host process, so it can reach the network and use host
 * resources. For **untrusted** execution, opt into `ContainerSandbox` (env
 * `LUMEY_SANDBOX_MODE=container`) — same `Sandbox` contract, but every command
 * runs in a throwaway container with dropped caps, `--network none` by default,
 * memory/pid caps, and a read-only rootfs. See `containerSandbox.ts` and
 * `docs/security/SANDBOX.md`.
 */
import { execFile, spawn } from 'child_process';
import { existsSync } from 'fs';
import { recordSandboxCommand } from '../../../../observability/metrics';
import { withSpan } from '../../../../observability/tracing';
import { constants as fsConstants, promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import {
  type ExecOptions,
  type ExecResult,
  type Sandbox,
  SandboxPathError,
} from './sandbox';
import { ownGitDirs, pinnedGitEnv, pushBranchIsolated, runHostGit, type GitDirs, type PushInput } from '../git/hostGit';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT = 1_000_000;
/** After the child exits, how long to wait for stdio to flush before resolving
 *  anyway — a backgrounded grandchild can hold the pipes open forever. */
const STDIO_FLUSH_GRACE_MS = 250;
/** readFile window: enough for any source file; a multi-GB artifact must not
 *  be slurped into memory (the tool layer clips further for the prompt). */
const MAX_READ_BYTES = 2_000_000;

export interface WorktreeSandboxOptions {
  /** The repo to attach the worktree to (required for `create`). */
  readonly repoPath?: string;
  /** Whether `dispose` should `git worktree remove` (we created a worktree). */
  readonly isWorktree?: boolean;
  /** Whether `dispose` may delete `root` (we created the directory). */
  readonly owned?: boolean;
  /**
   * A git ref that holds this run's uncommitted working-tree snapshot, living in
   * the shared clone so it survives the worktree being thrown away (and a
   * restart). `snapshot()` writes it; `create()` restores from it. Undefined = no
   * durable snapshot (snapshot/restore become no-ops).
   */
  readonly wipRef?: string;
  /** This worktree's git dirs, recorded at creation (see `pinnedGitEnv`). */
  readonly gitDirs?: GitDirs;
}

/**
 * The minimal environment a sandbox command inherits — deliberately excludes
 * every backend secret. Just enough for common toolchains (node/npm/git/python)
 * to find binaries and a home for caches; anything sensitive is passed
 * explicitly via ExecOptions.env by a trusted caller.
 */
const SANDBOX_ENV_ALLOWLIST = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ', 'TMPDIR', 'SHELL', 'USER', 'LOGNAME',
  // Windows programs need these to find system files, their profile and a temp folder.
  ...(process.platform === 'win32' ? ['SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMDATA'] : []),
];
function sandboxBaseEnv(): Record<string, string> {
  const base: Record<string, string> = {};
  for (const key of SANDBOX_ENV_ALLOWLIST) {
    const v = process.env[key];
    if (v) base[key] = v;
  }
  // Git on Windows stops at 260 characters otherwise. Through the environment, so nobody's repository is changed.
  if (process.platform === 'win32') Object.assign(base, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.longpaths', GIT_CONFIG_VALUE_0: 'true' });
  return base;
}

/**
 * On Windows a bare `bash` can be WSL's, which sees another file system. Use Git's,
 * or the one named by LUMEY_BASH_PATH.
 */
const BASH = (() => {
  if (process.platform !== 'win32') return 'bash';
  const candidates = [process.env.LUMEY_BASH_PATH, `${process.env.PROGRAMFILES}\\Git\\bin\\bash.exe`, `${process.env.LOCALAPPDATA}\\Programs\\Git\\bin\\bash.exe`];
  return candidates.find((p) => p && existsSync(p)) ?? 'bash';
})();

export class WorktreeSandbox implements Sandbox {
  readonly root: string;
  private readonly repoPath?: string;
  private readonly isWorktree: boolean;
  private readonly owned: boolean;
  private readonly wipRef?: string;
  private readonly gitDirs?: GitDirs;
  private disposed = false;

  constructor(root: string, opts: WorktreeSandboxOptions = {}) {
    this.root = path.resolve(root);
    this.repoPath = opts.repoPath;
    this.isWorktree = opts.isWorktree ?? false;
    this.owned = opts.owned ?? false;
    this.wipRef = opts.wipRef;
    this.gitDirs = opts.gitDirs;
  }

  /**
   * Add a detached git worktree under a fresh temp dir and wrap it. Normally it
   * checks out `ref` (the base branch). But when resuming — `wipRef` exists —
   * it starts from `resumeBranch`'s tip if that branch exists (so the run's
   * *committed* work is present and its history continues), then overlays the
   * *uncommitted* snapshot from `wipRef`. A fresh run has neither and starts clean.
   */
  static async create(opts: { repoPath: string; ref?: string; baseDir?: string; wipRef?: string; resumeBranch?: string }): Promise<WorktreeSandbox> {
    const base = opts.baseDir ?? path.join(os.tmpdir(), 'lumey-sandboxes');
    await fs.mkdir(base, { recursive: true });
    const dir = await fs.mkdtemp(path.join(base, 'run-'));

    const wipExists = opts.wipRef ? await refExists(opts.repoPath, opts.wipRef) : false;
    // Resume from the run's COMMIT branch whenever it exists — independent of the
    // WIP ref. The two are separate concerns: the branch carries committed work
    // (must always be continued so a re-engaged run doesn't reset onto the base
    // branch and clobber its own commits), the WIP ref is just an uncommitted
    // overlay restored on top. A fresh run has neither and starts from `ref`.
    let checkoutRef = opts.ref ?? 'HEAD';
    const resumeBranchExists = opts.resumeBranch ? await refExists(opts.repoPath, opts.resumeBranch) : false;
    if (resumeBranchExists) {
      checkoutRef = opts.resumeBranch!;
    }

    const res = await runGit(opts.repoPath, ['worktree', 'add', '--detach', dir, checkoutRef]);
    if (res.exitCode !== 0) {
      await fs.rm(dir, { recursive: true, force: true });
      throw new Error(`git worktree add failed: ${res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`}`);
    }
    // Recorded now, before any agent code can rewrite the workspace's .git file.
    const where = await runHostGit(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], { cwd: dir });
    const [gitDir, commonDir] = where.stdout.trim().split(/\r?\n/);
    if (where.exitCode !== 0 || !gitDir || !commonDir) {
      await runGit(opts.repoPath, ['worktree', 'remove', '--force', dir]).catch(() => undefined);
      throw new Error(`cannot locate the git directory of ${dir}: ${where.stderr.trim()}`);
    }
    const sandbox = new WorktreeSandbox(dir, {
      repoPath: opts.repoPath, isWorktree: true, owned: true, wipRef: opts.wipRef, gitDirs: { gitDir, commonDir },
    });
    if (wipExists) await sandbox.restoreWip();
    return sandbox;
  }

  /** Wrap an existing plain directory (no git) with the same guarantees. */
  static forDir(dir: string, opts: { owned?: boolean } = {}): WorktreeSandbox {
    return new WorktreeSandbox(dir, { owned: opts.owned ?? false });
  }

  resolve(relPath: string): string {
    const abs = path.resolve(this.root, relPath);
    const rel = path.relative(this.root, abs);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new SandboxPathError(relPath);
    }
    return abs;
  }

  private assertContained(realRoot: string, real: string, relPath: string): void {
    const rel = path.relative(realRoot, real);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new SandboxPathError(relPath);
    }
  }

  /**
   * Like {@link resolve} but ALSO follows symlinks and re-asserts containment
   * (M1 hardening): the lexical check can't stop `ln -s /etc/passwd x` inside
   * the worktree. Returns the physical path, so the caller opens what was checked.
   */
  private async resolveExisting(relPath: string): Promise<string> {
    const abs = this.resolve(relPath); // lexical guard first
    const real = await fs.realpath(abs); // ENOENT is the honest answer for a missing file
    // Compare against the REALPATH of root too — the root itself may sit under
    // a symlinked prefix (e.g. macOS /var → /private/var), which would
    // otherwise read as an escape.
    this.assertContained(await fs.realpath(this.root), real, relPath);
    return real;
  }

  /**
   * Physical path for a write, creating missing parent dirs. Every component is
   * checked, including the LAST: a symlink there would otherwise redirect the
   * write. Checks come before `mkdir`, which follows symlinks too.
   */
  private async resolveForWrite(relPath: string): Promise<string> {
    const abs = this.resolve(relPath);
    const realRoot = await fs.realpath(this.root);
    const exists = (p: string) => fs.lstat(p).then(() => true, () => false);

    let ancestor = path.dirname(abs);
    if (abs === this.root) ancestor = this.root;
    while (ancestor !== this.root && !(await exists(ancestor))) ancestor = path.dirname(ancestor);
    // A dangling link exists for lstat but not realpath: refuse it.
    const realAncestor = await fs.realpath(ancestor).catch(() => {
      throw new SandboxPathError(relPath);
    });
    this.assertContained(realRoot, realAncestor, relPath);

    const parent = path.join(realAncestor, path.relative(ancestor, path.dirname(abs)));
    await fs.mkdir(parent, { recursive: true });
    const target = path.join(parent, path.basename(abs));
    if (!(await fs.lstat(target).then((st) => st.isSymbolicLink(), () => false))) return target;
    const real = await fs.realpath(target).catch(() => {
      throw new SandboxPathError(relPath);
    });
    this.assertContained(realRoot, real, relPath);
    return real;
  }

  async readFile(relPath: string): Promise<string> {
    const abs = await this.resolveExisting(relPath);
    // Never slurp an unbounded file into memory — a multi-GB build artifact
    // would OOM the process long before the tool layer's char cap applies.
    const stat = await fs.stat(abs);
    if (stat.size <= MAX_READ_BYTES) return fs.readFile(abs, 'utf8');
    const fh = await fs.open(abs, 'r');
    try {
      const buf = Buffer.alloc(MAX_READ_BYTES);
      const { bytesRead } = await fh.read(buf, 0, MAX_READ_BYTES, 0);
      return `${buf.toString('utf8', 0, bytesRead)}\n…[file truncated: ${stat.size - bytesRead} more bytes not read]`;
    } finally {
      await fh.close();
    }
  }

  async writeFile(relPath: string, content: string): Promise<void> {
    const target = await this.resolveForWrite(relPath);
    // O_NOFOLLOW: if a link is swapped in after the check, fail, don't follow it.
    // (Undefined on Windows, where the check above is the control.)
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0);
    const fh = await fs.open(target, flags, 0o666);
    try {
      await fh.writeFile(content, 'utf8');
    } finally {
      await fh.close();
    }
  }

  async list(relDir: string): Promise<string[]> {
    return fs.readdir(await this.resolveExisting(relDir || '.'));
  }

  exec(command: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    // Observability (PR3): count each command by outcome (spawn failure or
    // non-zero exit = error). Only the binary name goes on the span — args can
    // carry content.
    const instrumented = this.execInner(command, args, opts);
    void instrumented.then(
      (r) => recordSandboxCommand(r.exitCode === 0 ? 'ok' : 'error'),
      () => recordSandboxCommand('error'),
    );
    return withSpan('sandbox.command', { 'lumey.command': command }, () => instrumented);
  }

  private execInner(command: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    const cwd = opts.cwd ? this.resolve(opts.cwd) : this.root;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;

    return new Promise<ExecResult>((resolve, reject) => {
      const child = spawn(command === 'bash' ? BASH : command, args, {
        cwd,
        shell: false,
        windowsHide: true,
        // Own process group, so timeout/abort can kill the whole tree — a
        // grandchild (e.g. `bash -c "npm run dev &"`) would otherwise survive
        // the kill AND hold the stdio pipes open, hanging the tool call forever.
        // (Windows has no process groups; there the tree is ended with taskkill.)
        detached: process.platform !== 'win32',
        // SECURITY (C1): sandbox children get a MINIMAL env, never the backend's
        // full process.env. The agent's tool commands are untrusted (LLM output)
        // — inheriting the process env would hand `printenv` the JWT secret, DB
        // URL, GitHub tokens, etc. Only PATH/HOME/locale essentials pass through,
        // plus whatever the caller explicitly injects (opts.env — resolved setup
        // secrets). This is the real workspace boundary until a container sandbox.
        env: { ...sandboxBaseEnv(), ...(opts.env ?? {}) },
      });
      const killTree = () => {
        if (child.pid && process.platform === 'win32') {
          execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => child.kill('SIGKILL'));
          return;
        }
        if (child.pid) {
          try {
            process.kill(-child.pid, 'SIGKILL'); // the whole group
            return;
          } catch {
            /* group already gone — fall through */
          }
        }
        child.kill('SIGKILL');
      };
      let stdout = '';
      let stderr = '';
      let truncated = false;
      let timedOut = false;
      let settled = false;

      const cap = (buf: string, chunk: Buffer): string => {
        if (buf.length >= maxBytes) {
          truncated = true;
          return buf;
        }
        const next = buf + chunk.toString('utf8');
        if (next.length > maxBytes) {
          truncated = true;
          return next.slice(0, maxBytes);
        }
        return next;
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killTree();
      }, timeoutMs);

      const onAbort = () => killTree();
      opts.signal?.addEventListener('abort', onAbort, { once: true });

      const cleanup = () => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
      };

      child.stdout?.on('data', (c: Buffer) => {
        stdout = cap(stdout, c);
      });
      child.stderr?.on('data', (c: Buffer) => {
        stderr = cap(stderr, c);
      });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });
      // 'close' waits for stdio to drain, which never happens when a leaked
      // grandchild holds the pipes — so resolve from 'exit' after a short
      // flush grace if 'close' hasn't fired by then.
      child.on('exit', (code) => {
        const grace = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({ stdout, stderr, exitCode: timedOut || opts.signal?.aborted ? null : code, timedOut, truncated });
        }, STDIO_FLUSH_GRACE_MS);
        grace.unref?.();
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ stdout, stderr, exitCode: timedOut || opts.signal?.aborted ? null : code, timedOut, truncated });
      });
    });
  }

  /**
   * Capture the worktree's full current state (tracked edits, new files, and
   * deletions) into `wipRef` — a commit in the shared object store, kept reachable
   * by the ref so git won't prune it. Non-destructive: the index is reset back to
   * HEAD afterward, so staging state and the working files are untouched. No-op for
   * a non-git / ref-less sandbox.
   */
  async snapshot(): Promise<void> {
    if (!this.isWorktree || !this.wipRef) return;
    if ((await this.git(['add', '-A'])).exitCode !== 0) return;
    const tree = (await this.git(['write-tree'])).stdout.trim();
    if (!tree) return;
    const head = (await this.git(['rev-parse', 'HEAD'])).stdout.trim();
    // Its own name: a server usually has no git identity, and git refuses to commit without one.
    const commit = await this.git(['-c', 'user.name=Lumey', '-c', 'user.email=runs@lumey.local', 'commit-tree', tree, '-p', head, '-m', 'lumey-wip']);
    if (commit.exitCode === 0) await this.git(['update-ref', this.wipRef, commit.stdout.trim()]);
    else console.warn(`[sandbox] could not keep unfinished work of ${this.wipRef}: ${commit.stderr.trim()}`);
    // Un-stage everything so the snapshot never leaves the index dirty.
    await this.git(['reset', '-q', 'HEAD']);
  }

  /** Delete the snapshot ref once the run is done. Idempotent. */
  async clearSnapshot(): Promise<void> {
    if (!this.wipRef || !this.repoPath) return;
    await runGit(this.repoPath, ['update-ref', '-d', this.wipRef]).catch(() => undefined);
  }

  /**
   * Overlay the `wipRef` snapshot onto this (freshly created) worktree: make the
   * working tree exactly match the snapshot's tree — restoring edits, new files,
   * and deletions — then reset the index back to HEAD so the restored changes read
   * as *uncommitted* again, exactly as they were when the run parked.
   */
  private async restoreWip(): Promise<void> {
    if (!this.wipRef) return;
    const tree = (await this.git(['rev-parse', '--verify', '--quiet', `${this.wipRef}^{tree}`])).stdout.trim();
    if (!tree) return;
    await this.git(['read-tree', '-u', '--reset', tree]);
    await this.git(['reset', '-q', 'HEAD']);
  }

  /** Run git inside this worktree (shares the clone's object store + refs). */
  private git(args: string[]): Promise<ExecResult> {
    return runHostGit(args, {
      cwd: this.root,
      env: this.gitDirs ? pinnedGitEnv(this.gitDirs, this.root) : {},
    });
  }

  async pushBranch(input: PushInput): Promise<ExecResult> {
    const dirs = this.gitDirs ?? (await ownGitDirs(this.root));
    if (!dirs) throw new Error('cannot push: the workspace is not a git repository');
    return pushBranchIsolated(dirs, input);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.isWorktree && this.repoPath) {
      const removed = await runGit(this.repoPath, ['worktree', 'remove', '--force', this.root])
        .then((r) => r.exitCode === 0)
        .catch(() => false);
      if (!removed) {
        // Don't leak silently: delete the directory ourselves and prune the
        // stale registration — accumulated stale worktrees eventually make
        // new `worktree add` calls fail.
        console.warn(`[sandbox] git worktree remove failed for ${this.root} — falling back to rm + prune`);
        await fs.rm(this.root, { recursive: true, force: true }).catch(() => undefined);
        await runGit(this.repoPath, ['worktree', 'prune']).catch(() => undefined);
      }
    } else if (this.owned) {
      await fs.rm(this.root, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/** True if `ref` resolves in the repo (a branch, tag, or our WIP ref). */
async function refExists(repoPath: string, ref: string): Promise<boolean> {
  return (await runGit(repoPath, ['rev-parse', '--verify', '--quiet', ref])).exitCode === 0;
}

/** Host git in the shared repo, with its git dir pinned (see `pinnedGitEnv`). */
async function runGit(repoPath: string, args: string[]): Promise<ExecResult> {
  const dirs = await ownGitDirs(repoPath);
  return runHostGit(args, { cwd: repoPath, env: dirs ? pinnedGitEnv(dirs) : {} });
}

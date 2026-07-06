/**
 * WorktreeSandbox — the local-dev Sandbox: a git worktree (or a plain temp dir)
 * with path-guarded fs and bounded, shell-free exec.
 *
 * A git worktree gives each run its own checkout of the repo at a ref, sharing
 * the object store but isolated on disk — cheap to create, cheap to throw away.
 * For non-git workspaces and tests, `forDir` wraps a plain directory with the
 * same guarantees.
 *
 * Isolation here is *process + path* level (good enough for trusted local dev).
 * Untrusted execution must move to a container sandbox (dropped caps, read-only
 * rootfs, controlled egress) — same `Sandbox` contract, stronger boundary.
 */
import { spawn } from 'child_process';
import { recordSandboxCommand } from '../../../../observability/metrics';
import { withSpan } from '../../../../observability/tracing';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import {
  type ExecOptions,
  type ExecResult,
  type Sandbox,
  SandboxPathError,
} from './sandbox';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT = 1_000_000;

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
}

/**
 * The minimal environment a sandbox command inherits — deliberately excludes
 * every backend secret. Just enough for common toolchains (node/npm/git/python)
 * to find binaries and a home for caches; anything sensitive is passed
 * explicitly via ExecOptions.env by a trusted caller.
 */
const SANDBOX_ENV_ALLOWLIST = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ', 'TMPDIR', 'SHELL', 'USER', 'LOGNAME'] as const;
function sandboxBaseEnv(): Record<string, string> {
  const base: Record<string, string> = {};
  for (const key of SANDBOX_ENV_ALLOWLIST) {
    const v = process.env[key];
    if (v) base[key] = v;
  }
  return base;
}

export class WorktreeSandbox implements Sandbox {
  readonly root: string;
  private readonly repoPath?: string;
  private readonly isWorktree: boolean;
  private readonly owned: boolean;
  private readonly wipRef?: string;
  private disposed = false;

  constructor(root: string, opts: WorktreeSandboxOptions = {}) {
    this.root = path.resolve(root);
    this.repoPath = opts.repoPath;
    this.isWorktree = opts.isWorktree ?? false;
    this.owned = opts.owned ?? false;
    this.wipRef = opts.wipRef;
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
    // Resuming with committed work → check out the run branch tip; else the base.
    let checkoutRef = opts.ref ?? 'HEAD';
    if (wipExists && opts.resumeBranch && (await refExists(opts.repoPath, opts.resumeBranch))) {
      checkoutRef = opts.resumeBranch;
    }

    const res = await runGit(opts.repoPath, ['worktree', 'add', '--detach', dir, checkoutRef]);
    if (res.exitCode !== 0) {
      await fs.rm(dir, { recursive: true, force: true });
      throw new Error(`git worktree add failed: ${res.stderr.trim() || res.stdout.trim()}`);
    }
    const sandbox = new WorktreeSandbox(dir, { repoPath: opts.repoPath, isWorktree: true, owned: true, wipRef: opts.wipRef });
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

  /**
   * Like {@link resolve} but ALSO follows symlinks and re-asserts containment
   * (M1 hardening): the lexical check can't stop `ln -s /etc/passwd x` inside
   * the worktree, so a real read/write confirms the physical target (or, for a
   * not-yet-existing write target, its parent dir) stays under root.
   */
  private async resolveReal(relPath: string, forWrite: boolean): Promise<string> {
    const abs = this.resolve(relPath); // lexical guard first
    const probe = forWrite ? path.dirname(abs) : abs;
    let real: string;
    try {
      real = await fs.realpath(probe);
    } catch {
      return abs; // target/parent doesn't exist yet — lexical guard already held
    }
    // Compare against the REALPATH of root too — the root itself may sit under
    // a symlinked prefix (e.g. macOS /var → /private/var), which would
    // otherwise read as an escape.
    const realRoot = await fs.realpath(this.root).catch(() => this.root);
    const rel = path.relative(realRoot, real);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new SandboxPathError(relPath);
    }
    return abs;
  }

  async readFile(relPath: string): Promise<string> {
    return fs.readFile(await this.resolveReal(relPath, false), 'utf8');
  }

  async writeFile(relPath: string, content: string): Promise<void> {
    // mkdir the parent first so realpath can resolve it, then symlink-check.
    const lexical = this.resolve(relPath);
    await fs.mkdir(path.dirname(lexical), { recursive: true });
    const abs = await this.resolveReal(relPath, true);
    await fs.writeFile(abs, content, 'utf8');
  }

  async list(relDir: string): Promise<string[]> {
    return fs.readdir(this.resolve(relDir || '.'));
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
      const child = spawn(command, args, {
        cwd,
        shell: false,
        // SECURITY (C1): sandbox children get a MINIMAL env, never the backend's
        // full process.env. The agent's tool commands are untrusted (LLM output)
        // — inheriting the process env would hand `printenv` the JWT secret, DB
        // URL, GitHub tokens, etc. Only PATH/HOME/locale essentials pass through,
        // plus whatever the caller explicitly injects (opts.env — resolved setup
        // secrets). This is the real workspace boundary until a container sandbox.
        env: { ...sandboxBaseEnv(), ...(opts.env ?? {}) },
      });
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
        child.kill('SIGKILL');
      }, timeoutMs);

      const onAbort = () => child.kill('SIGKILL');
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
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ stdout, stderr, exitCode: timedOut ? null : code, timedOut, truncated });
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
    const commit = (await this.git(['commit-tree', tree, '-p', head, '-m', 'lumey-wip'])).stdout.trim();
    if (commit) await this.git(['update-ref', this.wipRef, commit]);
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
    return runGit(this.root, args);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.isWorktree && this.repoPath) {
      await runGit(this.repoPath, ['worktree', 'remove', '--force', this.root]).catch(() => undefined);
    } else if (this.owned) {
      await fs.rm(this.root, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/** True if `ref` resolves in the repo (a branch, tag, or our WIP ref). */
async function refExists(repoPath: string, ref: string): Promise<boolean> {
  return (await runGit(repoPath, ['rev-parse', '--verify', '--quiet', ref])).exitCode === 0;
}

function runGit(repoPath: string, args: string[]): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', repoPath, ...args], { shell: false });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
    child.stderr?.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) =>
      resolve({ stdout, stderr, exitCode: code, timedOut: false, truncated: false }),
    );
  });
}

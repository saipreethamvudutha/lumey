/**
 * Run rollback — the one-click "undo what this run did" for its work product.
 *
 * A run's work lives in git: commits on its per-run branch (`lumey/run-<id>`)
 * and an uncommitted-WIP snapshot ref (`refs/lumey-wip/<id>`), both in the
 * shared local repo clone. Rolling back deletes both, so the work is discarded
 * without touching the base branch or any other run. Honest scope:
 *
 *   - LOCAL only. If the run pushed a branch / opened a PR, those remote
 *     artifacts are NOT force-deleted (an outward destructive action a human
 *     should take on GitHub) — the result says so explicitly.
 *   - Only a run that is finished or parked at review can be rolled back; a
 *     live run must be cancelled first (its loop owns the worktree).
 *   - An AWAITING_REVIEW run is transitioned to CANCELLED as part of rollback —
 *     "reject the work entirely" — recorded in the run trace.
 *
 * Everything is recorded (step + summary), so the rollback itself is auditable.
 */
import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import { RunStatus } from '@prisma/client';
import prisma from '../config/database';
import { logger } from '../lib/logger';
import { ConflictError, NotFoundError } from '../utils/errors';
import { isTerminal } from '../lib/runLifecycle';
import { appendStep, transitionRun } from './agentRun.service';
import { resolveRunRepoConfig } from './runRepoConfig.service';
import { runBranch, wipRefForRun } from '../modules/agent-runtime/runRefs';
import { repoClonePath } from '../modules/agent-runtime/runtime/workspace/repoWorkspace';

export interface RollbackResult {
  /** Whether the run's local commit branch existed and was deleted. */
  readonly branchDeleted: boolean;
  /** Whether the run's WIP snapshot ref existed and was cleared. */
  readonly wipCleared: boolean;
  /** Whether the run's status was moved to CANCELLED (from AWAITING_REVIEW). */
  readonly cancelled: boolean;
  /** Set when the run has remote artifacts (a PR) rollback deliberately leaves. */
  readonly remoteNote: string | null;
}

type GitExec = (args: string[], cwd: string) => Promise<{ exitCode: number | null; stderr: string }>;

const defaultGit: GitExec = (args, cwd) =>
  new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', cwd, ...args], { shell: false });
    let stderr = '';
    child.stderr?.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    child.on('error', reject);
    child.on('close', (exitCode) => resolve({ exitCode, stderr }));
  });

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

/** Locate the local repo clone this run worked in, or null (temp-dir run). */
async function resolveRepoPath(taskId: string): Promise<string | null> {
  const cfg = await resolveRunRepoConfig(taskId);
  if (cfg) {
    const dir = repoClonePath(`${cfg.owner}/${cfg.repo}`);
    if (await pathExists(dir)) return dir;
  }
  const envPath = process.env.LUMEY_RUN_REPO_PATH;
  if (envPath && (await pathExists(envPath))) return envPath;
  return null;
}

/**
 * Discard a run's local work product (commit branch + WIP snapshot). Guarded to
 * finished / review-parked runs; a live run must be cancelled first.
 */
export async function rollbackRun(runId: string, opts: { git?: GitExec } = {}): Promise<RollbackResult> {
  const git = opts.git ?? defaultGit;
  const run = await prisma.agentRun.findUnique({
    where: { id: runId },
    select: { id: true, taskId: true, status: true, pullRequests: { select: { id: true, url: true }, take: 1 } },
  });
  if (!run) throw new NotFoundError('Run');
  if (!isTerminal(run.status) && run.status !== RunStatus.AWAITING_REVIEW) {
    throw new ConflictError(`Run is ${run.status} — cancel it before rolling back its work.`);
  }

  // Transition FIRST (compare-and-swap), THEN delete refs. If a PR-feedback
  // re-engage moved this AWAITING_REVIEW run to QUEUED between our read and now,
  // the CAS in transitionRun throws — and we abort BEFORE destroying the branch,
  // so we never orphan a now-resumable run's committed work. A terminal run has
  // nothing to transition and skips straight to the deletes.
  let cancelled = false;
  if (run.status === RunStatus.AWAITING_REVIEW) {
    await transitionRun(runId, RunStatus.CANCELLED, { summary: 'Work rolled back by a human.' });
    cancelled = true;
  }

  let branchDeleted = false;
  let wipCleared = false;
  const repoPath = await resolveRepoPath(run.taskId);
  if (repoPath) {
    // Best-effort per ref: an absent branch/ref is a no-op, not an error — a
    // run that never committed simply has nothing on the branch.
    const branch = await git(['branch', '-D', runBranch(runId)], repoPath);
    branchDeleted = branch.exitCode === 0;
    const wip = await git(['update-ref', '-d', wipRefForRun(runId)], repoPath);
    wipCleared = wip.exitCode === 0;
  }

  const remoteNote = run.pullRequests.length
    ? `This run opened a pull request (${run.pullRequests[0].url ?? 'see task'}); the remote branch and PR were left untouched — close them on GitHub if the work is abandoned.`
    : null;

  await appendStep(runId, {
    type: 'COMMAND',
    title: 'Work rolled back',
    detail: [
      branchDeleted ? 'Deleted the run branch.' : 'No local run branch to delete.',
      wipCleared ? 'Cleared the WIP snapshot.' : 'No WIP snapshot to clear.',
      remoteNote ?? '',
    ].filter(Boolean).join(' '),
  }).catch(() => undefined);

  logger.info({ runId, branchDeleted, wipCleared, cancelled }, '[run-rollback] rolled back run work');
  return { branchDeleted, wipCleared, cancelled, remoteNote };
}

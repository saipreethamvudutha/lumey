/**
 * The git ref names a run's work lives under — shared between the runtime
 * (which writes them) and platform services like rollback (which clean them
 * up), so the format is defined exactly once.
 */

/** The per-run branch `git_commit` commits onto — the run's committed work. */
export function runBranch(runId: string): string {
  return `lumey/run-${runId}`;
}

/** The ref the sandbox snapshots uncommitted worktree state (WIP) into. */
export function wipRefForRun(runId: string): string {
  return `refs/lumey-wip/${runId}`;
}

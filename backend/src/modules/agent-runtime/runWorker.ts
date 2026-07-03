/**
 * The run worker pool — the *execution* half of the durable job queue.
 *
 * A fixed set of workers drain the queue (`runQueue.service.ts`): each loops
 * claim → execute → release. Because execution is decoupled from the request
 * that enqueued the run, two properties fall out for free:
 *   - **backpressure** — at most `concurrency` runs execute at once, no matter how
 *     many are submitted; the rest wait in the queue instead of stampeding the box.
 *   - **restart-durability** — a submitted (QUEUED) run survives a process death
 *     and is picked up by a worker after reboot, rather than being lost with the
 *     request that started it.
 *
 * While a worker executes a run it **heartbeats** the lease so a long-running run
 * is never mistaken for an abandoned one and stolen. When the run leaves the
 * worker (terminal, or parked awaiting a human) the lease is released.
 *
 * Actual run execution is still `dispatchRun` (error isolation + force-fail on a
 * crash), unchanged — the pool only decides *when* and *with what concurrency* it
 * runs.
 */
import { RunStatus } from '@prisma/client';
import { logger } from '../../lib/logger';
import { transitionRun } from '../../services/agentRun.service';
import { getAdapter } from './adapterRegistry';
import { dispatchRun } from './runExecutor';
import { claimNextRun, renewLease, releaseRun, type ClaimedRun } from './runQueue.service';
import type { RunContext } from './runtimeAdapter';

export interface WorkerPoolOptions {
  /** Max runs executing at once (one per worker loop). */
  concurrency: number;
  /** How long a worker sleeps when the queue is empty before scanning again. */
  pollIntervalMs: number;
  /** Lease duration; renewed at half this interval while a run executes. */
  leaseMs: number;
  /** Label prefix for worker ids (default "worker"). */
  workerIdPrefix?: string;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Execute exactly one claimed run: resolve its adapter, build the context, drive
 * `dispatchRun` while heartbeating the lease, and release the lease afterward no
 * matter how it ends. Exported for direct testing. An unclaimable adapter (should
 * never happen — `startRun` validates it before enqueue) fails the run cleanly.
 */
export async function executeClaimed(workerId: string, claimed: ClaimedRun, leaseMs: number): Promise<void> {
  let adapter;
  try {
    adapter = getAdapter(claimed.adapterId);
  } catch (err) {
    logger.error({ err, runId: claimed.runId, adapterId: claimed.adapterId }, '[run-worker] claimed run has no adapter — failing it');
    await transitionRun(claimed.runId, RunStatus.FAILED, { error: `Unknown runtime adapter: ${claimed.adapterId}` }).catch(() => undefined);
    await releaseRun(claimed.runId, workerId).catch(() => undefined);
    return;
  }

  const ctx: RunContext = {
    runId: claimed.runId,
    taskId: claimed.taskId,
    agentId: claimed.agentId,
    task: claimed.task,
  };

  // Heartbeat: keep this worker's lease ahead of expiry while the run executes.
  const heartbeat = setInterval(() => {
    void renewLease(claimed.runId, workerId, leaseMs).then((held) => {
      if (!held) logger.warn({ runId: claimed.runId, workerId }, '[run-worker] lost lease while executing (reclaimed elsewhere?)');
    }).catch(() => undefined);
  }, Math.max(1000, Math.floor(leaseMs / 2)));

  try {
    await dispatchRun(adapter, ctx);
  } finally {
    clearInterval(heartbeat);
    await releaseRun(claimed.runId, workerId).catch(() => undefined);
  }
}

/**
 * A pool of workers draining the durable run queue. `start()` spawns
 * `concurrency` independent loops; `stop()` lets each finish its current run and
 * then exit (graceful drain). Idempotent start/stop.
 */
export class RunWorkerPool {
  private running = false;
  private loops: Promise<void>[] = [];

  start(opts: WorkerPoolOptions): void {
    if (this.running) return;
    this.running = true;
    const prefix = opts.workerIdPrefix ?? 'worker';
    this.loops = Array.from({ length: opts.concurrency }, (_, i) => this.loop(`${prefix}-${i + 1}`, opts));
    logger.info({ concurrency: opts.concurrency, leaseMs: opts.leaseMs }, '[run-worker] pool started');
  }

  /** Stop claiming new work and wait for in-flight runs to finish. */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    await Promise.allSettled(this.loops);
    this.loops = [];
    logger.info('[run-worker] pool stopped');
  }

  isRunning(): boolean {
    return this.running;
  }

  private async loop(workerId: string, opts: WorkerPoolOptions): Promise<void> {
    while (this.running) {
      let claimed: ClaimedRun | null = null;
      try {
        claimed = await claimNextRun(workerId, { leaseMs: opts.leaseMs });
      } catch (err) {
        // A transient DB hiccup shouldn't kill the worker — back off and retry.
        logger.error({ err, workerId }, '[run-worker] claim failed; backing off');
        await sleep(opts.pollIntervalMs);
        continue;
      }
      if (!claimed) {
        await sleep(opts.pollIntervalMs);
        continue;
      }
      await executeClaimed(workerId, claimed, opts.leaseMs);
    }
  }
}

/** The process-wide pool the server boots. */
export const runWorkerPool = new RunWorkerPool();

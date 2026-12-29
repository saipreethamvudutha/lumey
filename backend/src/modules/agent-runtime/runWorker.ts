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
 * While a run executes in this process it **heartbeats** the lease so a
 * long-running run is never mistaken for an abandoned one and stolen. A run
 * that PARKS for a human (AWAITING_INPUT / PAUSED) frees its worker *slot* —
 * parked runs must not starve the queue — while the lease + heartbeat stay
 * with the live in-process loop until it fully ends; the lease is released
 * when the dispatch settles.
 *
 * Actual run execution is still `dispatchRun` (error isolation + force-fail on a
 * crash), unchanged — the pool only decides *when* and *with what concurrency* it
 * runs.
 */
import { RunStatus } from '@prisma/client';
import { bus } from '../../kernel';
import { logger } from '../../lib/logger';
import { transitionRun } from '../../services/agentRun.service';
import { getAdapter } from './adapterRegistry';
import type { RunTransitionedEvent } from './events';
import { dispatchRun } from './runExecutor';
import { claimNextRun, renewLease, releaseRun, runStopReason, type ClaimedRun } from './runQueue.service';
import type { RunContext, RuntimeAdapter } from './runtimeAdapter';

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

/** A run whose loop lives in this process. */
interface ActiveRun {
  readonly workerId: string;
  readonly adapter: RuntimeAdapter;
  readonly settled: Promise<void>;
  readonly stopHeartbeat: () => void;
  readonly state: { parked: boolean };
}
const active = new Map<string, ActiveRun>();

/**
 * Hand this process's runs over before it exits. A working run is interrupted and
 * re-queued. A run waiting for a human is already saved, so only its lease is
 * dropped, which lets another server act as soon as the human replies.
 */
async function handOverActiveRuns(): Promise<void> {
  await Promise.allSettled(
    [...active].map(async ([runId, run]) => {
      if (run.state.parked) {
        run.stopHeartbeat();
        await releaseRun(runId, run.workerId);
        return;
      }
      await run.adapter.interrupt?.(runId, 'requeue');
      await run.settled;
    }),
  );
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

  // The agent may have been switched off while this run waited in the queue.
  const blocked = await runStopReason(claimed.runId).catch(() => null);
  if (blocked) {
    if (blocked === 'agent-disabled') {
      await transitionRun(claimed.runId, RunStatus.CANCELLED, { summary: 'Not started: the agent is disabled.' }).catch(() => undefined);
    }
    await releaseRun(claimed.runId, workerId).catch(() => undefined);
    return;
  }

  const ctx: RunContext = {
    runId: claimed.runId,
    taskId: claimed.taskId,
    agentId: claimed.agentId,
    autonomyMode: claimed.autonomyMode,
    task: claimed.task,
  };

  // Heartbeat: keep this worker's lease ahead of expiry while the run executes.
  // Losing the lease means another worker may start the same run, so this one must
  // stop: two loops would push to the same branch. Not being able to reach the
  // database for a whole lease counts as losing it.
  let lastHeld = Date.now();
  const abandon = (why: string) => {
    clearInterval(heartbeat);
    logger.warn({ runId: claimed.runId, workerId, why }, '[run-worker] lease lost — abandoning the run here');
    void adapter.interrupt?.(claimed.runId, 'abandon').catch(() => undefined);
  };
  const beat = async () => {
    try {
      if (!(await renewLease(claimed.runId, workerId, leaseMs))) return abandon('claimed elsewhere');
      lastHeld = Date.now();
      const stop = await runStopReason(claimed.runId);
      if (!stop) return;
      clearInterval(heartbeat);
      logger.warn({ runId: claimed.runId, workerId, stop }, '[run-worker] stopping a run');
      await adapter.cancel(claimed.runId);
    } catch {
      if (Date.now() - lastHeld >= leaseMs) abandon('could not renew the lease');
    }
  };
  const heartbeat = setInterval(() => void beat(), Math.max(1000, Math.floor(leaseMs / 2)));

  // Free the WORKER SLOT the moment the run parks for a human: a run awaiting
  // a clarification answer or un-pause can sit for hours, and with a fixed
  // pool two parked runs would otherwise starve every QUEUED run behind them.
  // Subscribe BEFORE dispatch starts so even an instant park can't be missed.
  let slotFreed!: () => void;
  const state = { parked: false };
  const slotFree = new Promise<void>((resolve) => {
    slotFreed = resolve;
  });
  const unsub = bus.subscribe<RunTransitionedEvent>('run.transitioned', (e) => {
    if (e.runId !== claimed.runId) return;
    const parked = e.to === RunStatus.AWAITING_INPUT || e.to === RunStatus.PAUSED;
    state.parked = parked;
    if (parked) slotFreed();
  });

  // The dispatch owns the heartbeat + lease for the run's whole IN-PROCESS
  // lifetime — including a park and an in-memory fast-path resume — so the
  // lease keeps honestly saying "this process holds the live loop" and
  // recovery/durable paths can trust it. (A fast-path resume continues on
  // this background dispatch — a deliberate, bounded concurrency overshoot
  // in exchange for no starvation.)
  const settled = dispatchRun(adapter, ctx)
    .catch(() => undefined) // dispatchRun isolates run errors; a bad run must not kill its worker
    .finally(async () => {
      clearInterval(heartbeat);
      unsub();
      active.delete(claimed.runId);
      await releaseRun(claimed.runId, workerId).catch(() => undefined);
      slotFreed();
    });
  active.set(claimed.runId, { workerId, adapter, settled, stopHeartbeat: () => clearInterval(heartbeat), state });

  await slotFree;
}

/**
 * A pool of workers draining the durable run queue. `start()` spawns
 * `concurrency` independent loops; `stop()` hands their runs back to the queue for
 * another server to continue, then exits. Idempotent start/stop.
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

  /** Stop claiming new work, hand over in-flight runs, and wait for the loops to end. */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    await handOverActiveRuns();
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

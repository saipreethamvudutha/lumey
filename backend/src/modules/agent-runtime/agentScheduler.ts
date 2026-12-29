/**
 * The agent scheduler runner — a single periodic sweep that auto-dispatches runs
 * for ready, agent-assigned tasks (see `agentScheduler.service`). It turns the
 * board autonomous: assign a ready task to an agent and a run starts on its own.
 *
 * **Opt-in per agent.** Only agents whose policy says `autonomous` are considered, and no
 * agent is until a person says so. `LUMEY_SCHEDULER_ENABLED=false` turns the sweep off for
 * the whole deployment. One sweep at a time; a slow sweep never overlaps
 * itself. Governance still applies at dispatch (the policy kill-switch in
 * `startRun`), and the durable queue's worker pool does the actual execution.
 *
 * Single-instance assumption: run one scheduler per deployment. The "no in-flight
 * run" filter keeps a single sweeper idempotent; multi-instance coordination
 * (a lock / a unique active-run constraint) is a later hardening.
 */
import { logger } from '../../lib/logger';
import { dispatchDueTasks } from '../../services/agentScheduler.service';

export interface SchedulerOptions {
  /** How often to sweep the board for dispatchable work. */
  readonly intervalMs: number;
  /** Max runs to dispatch per sweep (backpressure on a big backlog). */
  readonly batchSize: number;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class AgentScheduler {
  private running = false;
  private loop: Promise<void> | null = null;

  start(opts: SchedulerOptions): void {
    if (this.running) return;
    this.running = true;
    this.loop = this.run(opts);
    logger.info({ intervalMs: opts.intervalMs, batchSize: opts.batchSize }, '[scheduler] started (autonomous dispatch on)');
  }

  /** Stop sweeping and wait for an in-progress sweep to finish. Idempotent. */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    await this.loop?.catch(() => undefined);
    this.loop = null;
    logger.info('[scheduler] stopped');
  }

  isRunning(): boolean {
    return this.running;
  }

  private async run(opts: SchedulerOptions): Promise<void> {
    while (this.running) {
      try {
        await dispatchDueTasks(opts.batchSize);
      } catch (err) {
        // A transient DB error shouldn't kill the scheduler — log and keep sweeping.
        logger.error({ err }, '[scheduler] sweep failed');
      }
      await sleep(opts.intervalMs);
    }
  }
}

/** The process-wide scheduler the server boots when enabled. */
export const agentScheduler = new AgentScheduler();

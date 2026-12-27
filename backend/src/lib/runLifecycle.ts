/**
 * The agent-run lifecycle state machine.
 *
 *   QUEUED ──► RUNNING ──► SUCCEEDED        (happy path)
 *      │  ▲       │  ├────► PAUSED          ─► RUNNING   (human suspend ↔ resume)
 *      │  └───────┼───────  PAUSED          ─► QUEUED    (durable resume: re-enqueue → rehydrate)
 *      │          │  ├────► AWAITING_REVIEW ─► RUNNING | SUCCEEDED
 *      │          │  ├────► AWAITING_INPUT  ─► RUNNING
 *      │          │  └────► BLOCKED         ─► RUNNING
 *      │          ├──► FAILED
 *      │          └──► QUEUED           (interrupted by a shutdown or crash: another worker resumes it)
 *      └──► FAILED                          (setup failed before the run started)
 *   (any non-terminal) ──► CANCELLED
 *
 * Transitions are validated centrally so neither the runtime adapter nor the
 * API can drive a run into an impossible state (e.g. resurrecting a CANCELLED
 * run, or jumping QUEUED straight to SUCCEEDED without doing work).
 */
import { RunStatus } from '@prisma/client';
import { ValidationError } from '../utils/errors';

/** Terminal states — a run that reaches one is finished and immutable. */
const TERMINAL: ReadonlySet<RunStatus> = new Set([
  RunStatus.SUCCEEDED,
  RunStatus.FAILED,
  RunStatus.CANCELLED,
]);

/** Allowed next states for each state. Computed enum keys keep this typed. */
const LEGAL: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  [RunStatus.QUEUED]: [RunStatus.RUNNING, RunStatus.FAILED, RunStatus.CANCELLED],
  [RunStatus.RUNNING]: [
    RunStatus.QUEUED,
    RunStatus.PAUSED,
    RunStatus.AWAITING_REVIEW,
    RunStatus.AWAITING_INPUT,
    RunStatus.BLOCKED,
    RunStatus.SUCCEEDED,
    RunStatus.FAILED,
    RunStatus.CANCELLED,
  ],
  // PAUSED is a human-held suspend: resume back to RUNNING (in-process), or tear
  // down (CANCELLED by a human, FAILED on an unrecoverable interruption). QUEUED
  // is the *durable* resume path — a run parked by a now-dead process goes back on
  // the queue for a worker to rehydrate from its stored transcript and continue.
  [RunStatus.PAUSED]: [RunStatus.RUNNING, RunStatus.QUEUED, RunStatus.CANCELLED, RunStatus.FAILED],
  // QUEUED: PR-review feedback re-engages the run durably (rehydrate + revise).
  [RunStatus.AWAITING_REVIEW]: [RunStatus.RUNNING, RunStatus.QUEUED, RunStatus.SUCCEEDED, RunStatus.FAILED, RunStatus.CANCELLED],
  // AWAITING_INPUT resumes to RUNNING in-process, or — for a clarification parked
  // by a now-dead process — re-enqueues (QUEUED) once the human answers, to be
  // rehydrated from the stored transcript with the answer folded in.
  [RunStatus.AWAITING_INPUT]: [RunStatus.RUNNING, RunStatus.QUEUED, RunStatus.CANCELLED, RunStatus.FAILED],
  [RunStatus.BLOCKED]: [RunStatus.RUNNING, RunStatus.CANCELLED, RunStatus.FAILED],
  [RunStatus.SUCCEEDED]: [],
  [RunStatus.FAILED]: [],
  [RunStatus.CANCELLED]: [],
};

export function isTerminal(status: RunStatus): boolean {
  return TERMINAL.has(status);
}

export function canTransition(from: RunStatus, to: RunStatus): boolean {
  return LEGAL[from].includes(to);
}

/** Throws {@link ValidationError} on an illegal transition. */
export function assertTransition(from: RunStatus, to: RunStatus): void {
  if (!canTransition(from, to)) {
    throw new ValidationError(`illegal run transition: ${from} → ${to}`);
  }
}

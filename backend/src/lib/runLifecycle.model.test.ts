/**
 * Phase 2.6 — model checking the run lifecycle graph.
 *
 * `runLifecycle.ts` draws a state machine in ASCII and then encodes it in a
 * table. This file checks the TABLE's structural properties exhaustively —
 * every state, every pair — rather than sampling the transitions someone
 * happened to think of.
 *
 * These are properties of the model itself. Whether the code ENFORCES the model
 * is a different question, answered against a real database in
 * `test/realDb/runLifecycleModel.real.test.ts` — a table can be perfect while
 * some service writes `status` directly around it.
 */
import { describe, it, expect } from 'vitest';
import { RunStatus } from '@prisma/client';
import { canTransition, isTerminal, assertTransition } from './runLifecycle';

const ALL = Object.values(RunStatus) as RunStatus[];
const TERMINAL = ALL.filter(isTerminal);
const NON_TERMINAL = ALL.filter((s) => !isTerminal(s));

/** Breadth-first reachability over the legal-transition relation. */
function reachableFrom(start: RunStatus): Set<RunStatus> {
  const seen = new Set<RunStatus>([start]);
  const queue = [start];
  while (queue.length) {
    const s = queue.shift()!;
    for (const next of ALL) {
      if (canTransition(s, next) && !seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen;
}

describe('the lifecycle graph is well-formed', () => {
  it('covers every RunStatus the schema defines', () => {
    // A new enum member with no entry would throw on lookup at runtime; this
    // fails at the model level instead, where the fix is obvious.
    for (const s of ALL) expect(() => canTransition(s, RunStatus.CANCELLED)).not.toThrow();
    expect(ALL).toHaveLength(9);
  });

  it('has exactly three terminal states', () => {
    expect(TERMINAL.sort()).toEqual([RunStatus.CANCELLED, RunStatus.FAILED, RunStatus.SUCCEEDED].sort());
  });

  // The defining property of "terminal": nothing leaves. A single outgoing edge
  // here would make every downstream guarantee — billing, receipts, audit —
  // conditional on nobody taking it.
  it('terminal states are absorbing: no outgoing edge, to anything, ever', () => {
    for (const from of TERMINAL) {
      for (const to of ALL) {
        expect(canTransition(from, to), `${from} → ${to} must be illegal`).toBe(false);
      }
    }
  });

  it('no state may transition to itself', () => {
    // A self-loop would let a run be "re-entered" without an observable change,
    // which makes step counting and lifecycle timestamps meaningless.
    for (const s of ALL) expect(canTransition(s, s), `${s} → ${s}`).toBe(false);
  });

  it('every non-terminal state can be cancelled in one step', () => {
    // The ASCII diagram claims "(any non-terminal) ──► CANCELLED". A human must
    // always be able to stop a run that has not finished.
    for (const s of NON_TERMINAL) {
      expect(canTransition(s, RunStatus.CANCELLED), `${s} → CANCELLED`).toBe(true);
    }
  });

  it('every non-terminal state can be failed in one step', () => {
    // The recovery reaper fails runs from several states after a restart; if
    // any non-terminal state could not be failed, such a run would be stranded
    // forever with no operator action able to resolve it.
    for (const s of NON_TERMINAL) {
      expect(canTransition(s, RunStatus.FAILED), `${s} → FAILED`).toBe(true);
    }
  });

  it('every state is reachable from QUEUED — no orphan states', () => {
    const reachable = reachableFrom(RunStatus.QUEUED);
    for (const s of ALL) expect(reachable.has(s), `${s} unreachable from QUEUED`).toBe(true);
  });

  it('every non-terminal state can still reach a terminal one — no dead ends', () => {
    // A non-terminal state that cannot reach a terminal state is a run that can
    // never finish: it would sit in the queue view forever, consuming a
    // concurrency slot nothing can free.
    for (const s of NON_TERMINAL) {
      const reachable = reachableFrom(s);
      expect(TERMINAL.some((t) => reachable.has(t)), `${s} cannot reach any terminal state`).toBe(true);
    }
  });

  it('the only ways back to QUEUED are a durable re-enqueue of a parked or interrupted run', () => {
    // QUEUED is re-entrant by design (durable resume), but only from states
    // that continue from a stored transcript: the three that park, and RUNNING when
    // its server stops. Any other edge into QUEUED would re-run finished work.
    const intoQueued = ALL.filter((s) => canTransition(s, RunStatus.QUEUED));
    expect(intoQueued.sort()).toEqual([RunStatus.AWAITING_INPUT, RunStatus.AWAITING_REVIEW, RunStatus.PAUSED, RunStatus.RUNNING].sort());
  });
});

describe('assertTransition agrees with canTransition, for all 81 pairs', () => {
  it('throws exactly when the transition is illegal', () => {
    for (const from of ALL) {
      for (const to of ALL) {
        if (canTransition(from, to)) {
          expect(() => assertTransition(from, to), `${from} → ${to} should be allowed`).not.toThrow();
        } else {
          expect(() => assertTransition(from, to), `${from} → ${to} should throw`).toThrow(/illegal run transition/);
        }
      }
    }
  });

  it('names both states in the refusal, so a log line is actionable', () => {
    expect(() => assertTransition(RunStatus.SUCCEEDED, RunStatus.RUNNING)).toThrow(/SUCCEEDED → RUNNING/);
  });
});

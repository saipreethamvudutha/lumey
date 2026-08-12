import { describe, it, expect } from 'vitest';
import { evaluateRunEligibility } from './runEligibility';

/**
 * One eligibility model for every "Run with agent" surface (board card +
 * task-detail panel). Same decision, same reason — and the reasons mirror the
 * server-side dispatch gates so a permitted click is never rejected.
 */
const ready = (over: Record<string, unknown> = {}) => ({
  status: 'TODO',
  acceptanceCriteria: [{ text: 'ships' }],
  latestRun: null,
  ...over,
});

describe('evaluateRunEligibility', () => {
  it('dispatchable: ready task, not done, no live run', () => {
    expect(evaluateRunEligibility(ready())).toEqual({ canDispatch: true, reason: null, code: null });
  });

  it('blocks a live run (derived from latestRun) with a consistent reason', () => {
    const r = evaluateRunEligibility(ready({ latestRun: { status: 'RUNNING' } }));
    expect(r.canDispatch).toBe(false);
    expect(r.reason).toMatch(/already in flight/i);
  });

  it('a terminal latestRun does NOT count as live', () => {
    expect(evaluateRunEligibility(ready({ latestRun: { status: 'SUCCEEDED' } })).canDispatch).toBe(true);
    expect(evaluateRunEligibility(ready({ latestRun: { status: 'FAILED' } })).canDispatch).toBe(true);
  });

  it('the hasActiveRun override wins over latestRun (task-detail authoritative source)', () => {
    // latestRun looks terminal, but the runs list says one is active → block.
    const r = evaluateRunEligibility(ready({ latestRun: { status: 'CANCELLED' } }), { hasActiveRun: true });
    expect(r.canDispatch).toBe(false);
    expect(r.reason).toMatch(/already in flight/i);
  });

  it('blocks a DONE task with a reopen hint', () => {
    const r = evaluateRunEligibility(ready({ status: 'DONE' }));
    expect(r.canDispatch).toBe(false);
    expect(r.reason).toMatch(/done/i);
  });

  it('blocks a task with no checkable acceptance criterion (matches the server gate)', () => {
    expect(evaluateRunEligibility(ready({ acceptanceCriteria: [] })).reason).toMatch(/acceptance criterion/i);
    expect(evaluateRunEligibility(ready({ acceptanceCriteria: [{ text: '  ' }] })).canDispatch).toBe(false);
  });

  it('live-run check precedes the readiness/done checks (most actionable reason first)', () => {
    // Not ready AND a run is live → the live-run reason wins.
    const r = evaluateRunEligibility(ready({ acceptanceCriteria: [], latestRun: { status: 'RUNNING' } }));
    expect(r.reason).toMatch(/already in flight/i);
  });

  it('null-safe on a missing task', () => {
    expect(evaluateRunEligibility(null).canDispatch).toBe(false);
    expect(evaluateRunEligibility(undefined).reason).toMatch(/not loaded/i);
  });
});

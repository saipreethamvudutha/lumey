import { describe, it, expect } from 'vitest';
import { isAgentReady, runNeedsHuman, humanWaitKind } from './agentReadiness';

/**
 * Board-side mirrors of the backend agent-readiness gate + HITL state. These
 * must match backend/src/lib/taskReadiness.ts exactly, or the board would
 * advertise a task as dispatch-able that the scheduler then refuses.
 */
describe('isAgentReady — mirrors evaluateAgentReadiness', () => {
  it('ready with ≥1 non-empty-text acceptance criterion', () => {
    expect(isAgentReady({ acceptanceCriteria: [{ text: 'works', done: false }] })).toBe(true);
    expect(isAgentReady({ acceptanceCriteria: [{ text: '', done: false }, { text: 'has AC' }] })).toBe(true);
  });
  it('not ready with none / empty / whitespace-only criteria', () => {
    expect(isAgentReady({ acceptanceCriteria: [] })).toBe(false);
    expect(isAgentReady({ acceptanceCriteria: [{ text: '   ', done: false }] })).toBe(false);
    expect(isAgentReady({ acceptanceCriteria: [{ text: '' }] })).toBe(false);
  });
  it('fails closed on missing / malformed shapes (never crashes)', () => {
    expect(isAgentReady(null)).toBe(false);
    expect(isAgentReady(undefined)).toBe(false);
    expect(isAgentReady({})).toBe(false);
    expect(isAgentReady({ acceptanceCriteria: 'nope' })).toBe(false);
    expect(isAgentReady({ acceptanceCriteria: [null, 42, { done: true }] })).toBe(false);
  });
});

describe('runNeedsHuman / humanWaitKind', () => {
  it('true only for AWAITING_INPUT / AWAITING_REVIEW', () => {
    expect(runNeedsHuman({ latestRun: { status: 'AWAITING_INPUT' } })).toBe(true);
    expect(runNeedsHuman({ latestRun: { status: 'AWAITING_REVIEW' } })).toBe(true);
    expect(runNeedsHuman({ latestRun: { status: 'RUNNING' } })).toBe(false);
    expect(runNeedsHuman({ latestRun: { status: 'SUCCEEDED' } })).toBe(false);
  });
  it('null-safe when there is no run (non-agent viewers, or no run yet)', () => {
    expect(runNeedsHuman({ latestRun: null })).toBe(false);
    expect(runNeedsHuman({})).toBe(false);
    expect(runNeedsHuman(null)).toBe(false);
  });
  it('humanWaitKind names the action', () => {
    expect(humanWaitKind({ latestRun: { status: 'AWAITING_INPUT' } })).toBe('input');
    expect(humanWaitKind({ latestRun: { status: 'AWAITING_REVIEW' } })).toBe('review');
    expect(humanWaitKind({ latestRun: { status: 'RUNNING' } })).toBeNull();
    expect(humanWaitKind(null)).toBeNull();
  });
});

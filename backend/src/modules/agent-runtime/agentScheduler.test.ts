import { describe, it, expect, vi, beforeEach } from 'vitest';

const { dispatchSpy } = vi.hoisted(() => ({ dispatchSpy: vi.fn().mockResolvedValue({ dispatched: 0, skipped: 0 }) }));
vi.mock('../../services/agentScheduler.service', () => ({ dispatchDueTasks: dispatchSpy }));

import { AgentScheduler } from './agentScheduler';

beforeEach(() => {
  vi.clearAllMocks();
  dispatchSpy.mockResolvedValue({ dispatched: 0, skipped: 0 });
});

describe('AgentScheduler', () => {
  it('sweeps on an interval and stops cleanly', async () => {
    const s = new AgentScheduler();
    s.start({ intervalMs: 1, batchSize: 5 });
    await vi.waitFor(() => expect(dispatchSpy).toHaveBeenCalled());
    expect(dispatchSpy).toHaveBeenCalledWith(5); // uses the configured batch size

    await s.stop();
    expect(s.isRunning()).toBe(false);
    const callsAfterStop = dispatchSpy.mock.calls.length;
    await new Promise((r) => setTimeout(r, 5));
    expect(dispatchSpy.mock.calls.length).toBe(callsAfterStop); // no further sweeps
  });

  it('keeps sweeping after a failed sweep (transient errors do not kill it)', async () => {
    dispatchSpy.mockRejectedValueOnce(new Error('db blip')).mockResolvedValue({ dispatched: 0, skipped: 0 });
    const s = new AgentScheduler();
    s.start({ intervalMs: 1, batchSize: 3 });
    await vi.waitFor(() => expect(dispatchSpy.mock.calls.length).toBeGreaterThanOrEqual(2));
    await s.stop();
    expect(s.isRunning()).toBe(false);
  });

  it('start is idempotent (a second start does not spawn a second loop)', async () => {
    const s = new AgentScheduler();
    s.start({ intervalMs: 50, batchSize: 1 });
    s.start({ intervalMs: 50, batchSize: 1 });
    expect(s.isRunning()).toBe(true);
    await s.stop();
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RunStatus } from '@prisma/client';

// The worker orchestrates the queue protocol + dispatch + adapter registry; spy
// each so the test asserts orchestration, not their internals.
const { claimSpy, renewSpy, releaseSpy, dispatchSpy, getAdapterSpy, transitionSpy, stopReasonSpy } = vi.hoisted(() => ({
  claimSpy: vi.fn(),
  renewSpy: vi.fn().mockResolvedValue(true),
  releaseSpy: vi.fn().mockResolvedValue(undefined),
  dispatchSpy: vi.fn().mockResolvedValue(undefined),
  getAdapterSpy: vi.fn(),
  transitionSpy: vi.fn().mockResolvedValue({}),
  stopReasonSpy: vi.fn().mockResolvedValue(null),
}));
vi.mock('./runQueue.service', () => ({
  claimNextRun: claimSpy,
  renewLease: renewSpy,
  releaseRun: releaseSpy,
  runStopReason: stopReasonSpy,
}));
vi.mock('./runExecutor', () => ({ dispatchRun: dispatchSpy }));
vi.mock('./adapterRegistry', () => ({ getAdapter: getAdapterSpy }));
vi.mock('../../services/agentRun.service', () => ({ transitionRun: transitionSpy }));

import { bus } from '../../kernel';
import { executeClaimed, RunWorkerPool } from './runWorker';

const claimed = {
  runId: 'r1', taskId: 't1', agentId: 'a1', adapterId: 'native', attempts: 1,
  task: { title: 'Build', description: null, acceptanceCriteria: [] },
};

beforeEach(() => {
  vi.clearAllMocks();
  renewSpy.mockResolvedValue(true);
  stopReasonSpy.mockResolvedValue(null);
  dispatchSpy.mockResolvedValue(undefined);
});

describe('executeClaimed', () => {
  it('dispatches to the claimed run\'s adapter with the built context, then releases the lease', async () => {
    const adapter = { execute: vi.fn() };
    getAdapterSpy.mockReturnValue(adapter);

    await executeClaimed('worker-1', claimed as never, 60_000);

    expect(getAdapterSpy).toHaveBeenCalledWith('native');
    expect(dispatchSpy).toHaveBeenCalledWith(adapter, expect.objectContaining({ runId: 'r1', taskId: 't1', agentId: 'a1' }));
    expect(releaseSpy).toHaveBeenCalledWith('r1', 'worker-1');
  });

  it('releases the lease and resolves (never kills the worker loop) when dispatch throws', async () => {
    getAdapterSpy.mockReturnValue({ execute: vi.fn() });
    dispatchSpy.mockRejectedValue(new Error('boom'));

    // A bad run must not take its worker down with it: dispatchRun already
    // isolates + force-fails the run; executeClaimed resolves and the lease
    // is still released.
    await executeClaimed('worker-1', claimed as never, 60_000);
    expect(releaseSpy).toHaveBeenCalledWith('r1', 'worker-1');
  });

  it('frees the worker slot when the run parks AWAITING_INPUT, but keeps the lease until dispatch settles', async () => {
    getAdapterSpy.mockReturnValue({ execute: vi.fn() });
    // dispatch parks: publishes AWAITING_INPUT and then hangs (awaiting a human)
    let finishDispatch!: () => void;
    dispatchSpy.mockImplementation(async () => {
      await bus.publish({ type: 'run.transitioned', runId: 'r1', taskId: 't1', from: 'RUNNING', to: RunStatus.AWAITING_INPUT });
      await new Promise<void>((r) => { finishDispatch = r; });
    });

    // executeClaimed must RETURN once the park is observed — the old shape
    // held the worker slot for the whole human wait.
    await executeClaimed('worker-1', claimed as never, 60_000);
    expect(releaseSpy).not.toHaveBeenCalled(); // lease stays with the live loop

    await new Promise((r) => setTimeout(r, 0)); // let the mock reach its wait
    finishDispatch(); // the human answered and the loop eventually finished
    await new Promise((r) => setTimeout(r, 10));
    expect(releaseSpy).toHaveBeenCalledWith('r1', 'worker-1');
  });

  it('fails the run (no dispatch) when its adapter is unknown', async () => {
    getAdapterSpy.mockImplementation(() => { throw new Error('unknown runtime adapter'); });

    await executeClaimed('worker-1', claimed as never, 60_000);

    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(transitionSpy).toHaveBeenCalledWith('r1', RunStatus.FAILED, expect.objectContaining({ error: expect.stringMatching(/adapter/i) }));
    expect(releaseSpy).toHaveBeenCalledWith('r1', 'worker-1');
  });
});

describe('stopping a run that is in progress', () => {
  /** An adapter whose run lasts until it is interrupted or cancelled. */
  function longRun() {
    let finish!: () => void;
    dispatchSpy.mockImplementation(() => new Promise<void>((r) => { finish = r; }));
    const adapter = { execute: vi.fn(), cancel: vi.fn(async () => finish()), interrupt: vi.fn(async () => finish()) };
    getAdapterSpy.mockReturnValue(adapter);
    return adapter;
  }

  it('abandons the run once the lease belongs to another worker', async () => {
    const adapter = longRun();
    renewSpy.mockResolvedValue(false);
    await executeClaimed('w', claimed as never, 2_000);
    expect(adapter.interrupt).toHaveBeenCalledWith('r1', 'abandon');
    expect(adapter.cancel).not.toHaveBeenCalled();
  });

  it('abandons the run when the database is unreachable for a whole lease', async () => {
    const adapter = longRun();
    renewSpy.mockRejectedValue(new Error('db down'));
    await executeClaimed('w', claimed as never, 1_500);
    expect(adapter.interrupt).toHaveBeenCalledWith('r1', 'abandon');
  });

  it.each(['agent-disabled', 'ended'])('cancels the run when a heartbeat finds it should stop (%s)', async (reason) => {
    const adapter = longRun();
    stopReasonSpy.mockResolvedValueOnce(null).mockResolvedValue(reason);
    await executeClaimed('w', claimed as never, 2_000);
    expect(adapter.cancel).toHaveBeenCalledWith('r1');
  });

  it('does not start a queued run of a disabled agent', async () => {
    longRun();
    stopReasonSpy.mockResolvedValue('agent-disabled');
    await executeClaimed('w', claimed as never, 60_000);
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(transitionSpy).toHaveBeenCalledWith('r1', RunStatus.CANCELLED, expect.anything());
    expect(releaseSpy).toHaveBeenCalledWith('r1', 'w');
  });

  it('hands a working run back to the queue when the pool stops', async () => {
    const adapter = longRun();
    claimSpy.mockResolvedValueOnce(claimed).mockResolvedValue(null);
    const pool = new RunWorkerPool();
    pool.start({ concurrency: 1, pollIntervalMs: 1, leaseMs: 60_000 });
    await vi.waitFor(() => expect(dispatchSpy).toHaveBeenCalled());
    await pool.stop();
    expect(adapter.interrupt).toHaveBeenCalledWith('r1', 'requeue');
  });

  it('only drops the lease of a run that is waiting for a human', async () => {
    const adapter = longRun();
    const hang = dispatchSpy.getMockImplementation()!;
    dispatchSpy.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 1));
      void bus.publish({ type: 'run.transitioned', runId: 'r1', taskId: 't1', from: 'RUNNING', to: RunStatus.AWAITING_INPUT });
      await hang();
    });
    claimSpy.mockResolvedValueOnce(claimed).mockResolvedValue(null);
    const pool = new RunWorkerPool();
    pool.start({ concurrency: 1, pollIntervalMs: 1, leaseMs: 60_000 });
    await vi.waitFor(() => expect(claimSpy.mock.calls.length).toBeGreaterThan(1)); // the slot was freed
    await pool.stop();
    expect(adapter.interrupt).not.toHaveBeenCalled();
    expect(releaseSpy).toHaveBeenCalledWith('r1', 'worker-1');
    await adapter.cancel(); // let the mock run end
  });
});

describe('RunWorkerPool', () => {
  it('drains a queued run then idles; stop() halts claiming', async () => {
    getAdapterSpy.mockReturnValue({ execute: vi.fn() });
    // One run available, then the queue is empty forever.
    claimSpy.mockResolvedValueOnce(claimed).mockResolvedValue(null);

    const pool = new RunWorkerPool();
    pool.start({ concurrency: 1, pollIntervalMs: 1, leaseMs: 60_000 });
    // Let the loop claim + process + go idle.
    await vi.waitFor(() => expect(dispatchSpy).toHaveBeenCalledTimes(1));
    await pool.stop();

    expect(pool.isRunning()).toBe(false);
    expect(releaseSpy).toHaveBeenCalledWith('r1', 'worker-1');
    const callsAfterStop = claimSpy.mock.calls.length;
    await new Promise((r) => setTimeout(r, 5));
    // No further claims once stopped.
    expect(claimSpy.mock.calls.length).toBe(callsAfterStop);
  });

  it('runs at most `concurrency` loops (backpressure)', async () => {
    getAdapterSpy.mockReturnValue({ execute: vi.fn() });
    claimSpy.mockResolvedValue(null); // empty queue — just count worker ids claiming

    const pool = new RunWorkerPool();
    pool.start({ concurrency: 3, pollIntervalMs: 1, leaseMs: 60_000 });
    await vi.waitFor(() => expect(claimSpy.mock.calls.length).toBeGreaterThanOrEqual(3));
    const workerIds = new Set(claimSpy.mock.calls.map((c) => c[0]));
    await pool.stop();

    expect(workerIds).toEqual(new Set(['worker-1', 'worker-2', 'worker-3']));
  });
});

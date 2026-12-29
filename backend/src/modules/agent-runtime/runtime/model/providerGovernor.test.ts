import { describe, it, expect, vi, beforeEach } from 'vitest';

// Metrics are fire-and-forget side effects; stub so tests stay on the logic.
vi.mock('../../../../observability/metrics', () => ({
  recordProviderInflight: vi.fn(),
  recordProviderAdmissionBlock: vi.fn(),
  recordProviderCircuit: vi.fn(),
}));

import {
  ProviderGovernor,
  governorConfigFromEnv,
  governModelClient,
  ProviderOverloadedError,
  ProviderUnavailableError,
  type GovernorConfig,
} from './providerGovernor';
import { ModelContextOverflowError } from './errors';
import type { ModelClient } from './types';

const cfg = (over: Partial<GovernorConfig> = {}): GovernorConfig => ({
  maxConcurrent: 2,
  maxQueue: 2,
  breakerThreshold: 3,
  breakerCooldownMs: 1000,
  ...over,
});

/** A governor with a fixed config and a controllable clock. */
function makeGovernor(config: GovernorConfig, clock: { t: number }) {
  return new ProviderGovernor(() => config, () => clock.t);
}

describe('governorConfigFromEnv', () => {
  it('per-kind key wins over global, and SELF_HOSTED maps to the SELFHOSTED token', () => {
    const env = { LUMEY_PROVIDER_MAX_CONCURRENT: '4', LUMEY_SELFHOSTED_MAX_CONCURRENT: '7' } as NodeJS.ProcessEnv;
    expect(governorConfigFromEnv('SELF_HOSTED', env).maxConcurrent).toBe(7);
    expect(governorConfigFromEnv('LOCAL', env).maxConcurrent).toBe(4); // global fallback
  });

  it('defaults to unlimited concurrency when nothing is set', () => {
    expect(governorConfigFromEnv('FRONTIER', {} as NodeJS.ProcessEnv).maxConcurrent).toBeNull();
  });
});

describe('ProviderGovernor — concurrency + backpressure', () => {
  const clock = { t: 0 };
  beforeEach(() => { clock.t = 0; });

  it('admits up to maxConcurrent immediately', async () => {
    const g = makeGovernor(cfg({ maxConcurrent: 2 }), clock);
    const a = await g.acquire('LOCAL');
    const b = await g.acquire('LOCAL');
    expect(a).toBeTruthy();
    expect(b).toBeTruthy();
    const snap = g.snapshot()[0];
    expect(snap.inflight).toBe(2);
    expect(snap.saturated).toBe(true);
  });

  it('queues a waiter past the cap and admits it when a slot frees', async () => {
    const g = makeGovernor(cfg({ maxConcurrent: 1, maxQueue: 5 }), clock);
    const a = await g.acquire('LOCAL');
    let admitted = false;
    const pending = g.acquire('LOCAL').then((lease) => { admitted = true; return lease; });
    await Promise.resolve();
    expect(admitted).toBe(false); // still queued
    expect(g.snapshot()[0].queued).toBe(1);

    a.success(); // free the slot → the waiter is admitted
    const b = await pending;
    expect(admitted).toBe(true);
    b.success();
  });

  it('sheds with ProviderOverloadedError when concurrency + queue are full', async () => {
    const g = makeGovernor(cfg({ maxConcurrent: 1, maxQueue: 1 }), clock);
    await g.acquire('LOCAL');              // fills the single slot
    void g.acquire('LOCAL').catch(() => {}); // fills the single queue slot
    await Promise.resolve();
    await expect(g.acquire('LOCAL')).rejects.toBeInstanceOf(ProviderOverloadedError);
  });

  it('caps are PER KIND — a saturated LOCAL does not block FRONTIER', async () => {
    const g = makeGovernor(cfg({ maxConcurrent: 1, maxQueue: 0 }), clock);
    await g.acquire('LOCAL'); // LOCAL now at capacity (1/1)
    // FRONTIER has its own independent slot → admits immediately, no queueing.
    const f = await g.acquire('FRONTIER');
    expect(f).toBeTruthy();
    // And LOCAL is genuinely full (queue size 0 → sheds).
    await expect(g.acquire('LOCAL')).rejects.toBeInstanceOf(ProviderOverloadedError);
    const kinds = g.snapshot().map((p) => `${p.kind}:${p.inflight}`).sort();
    expect(kinds).toEqual(['FRONTIER:1', 'LOCAL:1']);
  });

  it('admits queued waiters in FIFO order as slots free', async () => {
    const g = makeGovernor(cfg({ maxConcurrent: 1, maxQueue: 5 }), clock);
    const held = await g.acquire('LOCAL'); // holds the only slot
    const order: number[] = [];
    const w1 = g.acquire('LOCAL').then((l) => { order.push(1); return l; });
    const w2 = g.acquire('LOCAL').then((l) => { order.push(2); return l; });
    await Promise.resolve();
    expect(g.snapshot()[0].queued).toBe(2);

    held.success();           // frees slot → first waiter (w1) admitted
    (await w1).success();     // w1 done → second waiter (w2) admitted
    await w2;
    expect(order).toEqual([1, 2]); // strict FIFO, not LIFO or arbitrary
  });

  it('a double-settled lease frees the slot exactly once (no negative inflight)', async () => {
    const g = makeGovernor(cfg({ maxConcurrent: 2 }), clock);
    const a = await g.acquire('LOCAL');
    await g.acquire('LOCAL'); // inflight = 2
    a.success();
    a.success(); // second call must be a no-op (settled guard)
    a.failure(); // and this too
    expect(g.snapshot()[0].inflight).toBe(1); // exactly one slot freed, not three
  });
});

describe('ProviderGovernor — circuit breaker', () => {
  const clock = { t: 0 };
  beforeEach(() => { clock.t = 0; });

  it('opens after breakerThreshold consecutive failures, then fails fast', async () => {
    const g = makeGovernor(cfg({ maxConcurrent: 5, breakerThreshold: 3, breakerCooldownMs: 1000 }), clock);
    for (let i = 0; i < 3; i++) {
      const lease = await g.acquire('FRONTIER');
      lease.failure();
    }
    expect(g.snapshot()[0].circuit).toBe('open');
    await expect(g.acquire('FRONTIER')).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  it('a success resets the failure streak before the breaker trips', async () => {
    const g = makeGovernor(cfg({ maxConcurrent: 5, breakerThreshold: 3 }), clock);
    (await g.acquire('FRONTIER')).failure();
    (await g.acquire('FRONTIER')).failure();
    (await g.acquire('FRONTIER')).success(); // resets streak
    (await g.acquire('FRONTIER')).failure();
    expect(g.snapshot()[0].circuit).toBe('closed'); // only 1 failure since reset
  });

  it('half-opens after cooldown; a successful trial closes the circuit', async () => {
    const g = makeGovernor(cfg({ maxConcurrent: 5, breakerThreshold: 2, breakerCooldownMs: 1000 }), clock);
    (await g.acquire('FRONTIER')).failure();
    (await g.acquire('FRONTIER')).failure(); // opens at t=0, openUntil=1000
    expect(g.snapshot()[0].circuit).toBe('open');

    clock.t = 1500; // past cooldown → half-open
    expect(g.snapshot()[0].circuit).toBe('half-open');
    const trial = await g.acquire('FRONTIER'); // the one allowed probe
    // A second concurrent request during half-open is refused.
    await expect(g.acquire('FRONTIER')).rejects.toBeInstanceOf(ProviderUnavailableError);
    trial.success(); // probe ok → close
    expect(g.snapshot()[0].circuit).toBe('closed');
  });

  it('a failed half-open trial re-opens the circuit for another cooldown', async () => {
    const g = makeGovernor(cfg({ maxConcurrent: 5, breakerThreshold: 2, breakerCooldownMs: 1000 }), clock);
    (await g.acquire('FRONTIER')).failure();
    (await g.acquire('FRONTIER')).failure();
    clock.t = 1500;
    const trial = await g.acquire('FRONTIER');
    trial.failure(); // probe fails → re-open until 1500+1000
    clock.t = 1600;
    expect(g.snapshot()[0].circuit).toBe('open');
  });
});

describe('governModelClient', () => {
  const clock = { t: 0 };
  beforeEach(() => { clock.t = 0; });

  const baseClient = (impl: Partial<ModelClient> = {}): ModelClient => ({
    model: 'test-model',
    complete: vi.fn().mockResolvedValue({ content: 'ok', toolCalls: [], finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'test-model' }),
    stream: vi.fn(),
    ...impl,
  });

  it('passes through complete() and reports success to the breaker', async () => {
    const g = makeGovernor(cfg({ maxConcurrent: 1 }), clock);
    const base = baseClient();
    const client = governModelClient(base, 'LOCAL', {} as NodeJS.ProcessEnv, g);
    const res = await client.complete({ messages: [] });
    expect(res.content).toBe('ok');
    // Slot released after the call — a second call still admits.
    await expect(client.complete({ messages: [] })).resolves.toBeTruthy();
  });

  it('releases the slot when a stream consumer breaks early (no leak)', async () => {
    const g = makeGovernor(cfg({ maxConcurrent: 1 }), clock);
    async function* chunks() {
      yield { delta: 'a' } as never;
      yield { delta: 'b' } as never;
      yield { delta: 'c' } as never;
    }
    const base = baseClient({ stream: () => chunks() });
    const client = governModelClient(base, 'LOCAL', {} as NodeJS.ProcessEnv, g);

    // Consume only the first chunk, then break — the generator is .return()ed.
    for await (const _ of client.stream({ messages: [] })) { void _; break; }

    // The single slot must be free again — a second call still admits.
    expect(g.snapshot()[0].inflight).toBe(0);
    await expect(client.complete({ messages: [] })).resolves.toBeTruthy();
  });

  it('reports failure to the breaker and rethrows, releasing the slot', async () => {
    const g = makeGovernor(cfg({ maxConcurrent: 1, breakerThreshold: 1, breakerCooldownMs: 1000 }), clock);
    const base = baseClient({ complete: vi.fn().mockRejectedValue(new Error('boom')) });
    const client = governModelClient(base, 'FRONTIER', {} as NodeJS.ProcessEnv, g);
    await expect(client.complete({ messages: [] })).rejects.toThrow('boom');
    // One failure at threshold=1 opens the circuit → next admit fails fast.
    await expect(client.complete({ messages: [] })).rejects.toBeInstanceOf(ProviderUnavailableError);
  });
});

describe('several agents on one model server', () => {
  const clock = { t: 0 };
  const at = (url: string) => ({ LUMEY_LOCAL_MODEL: 'm', LUMEY_LOCAL_MODEL_URL: url }) as NodeJS.ProcessEnv;

  it('does not let one sick server block another', async () => {
    const g = makeGovernor(cfg({ breakerThreshold: 1 }), clock);
    (await g.acquire('LOCAL', at('http://a/v1'))).failure();
    await expect(g.acquire('LOCAL', at('http://a/v1'))).rejects.toBeInstanceOf(ProviderUnavailableError);
    await expect(g.acquire('LOCAL', at('http://b/v1'))).resolves.toBeDefined();
  });

  it('lets a cancelled run leave the queue at once', async () => {
    const g = makeGovernor(cfg({ maxConcurrent: 1 }), clock);
    const held = await g.acquire('LOCAL');
    const ac = new AbortController();
    const waiting = g.acquire('LOCAL', process.env, ac.signal);
    ac.abort();
    await expect(waiting).rejects.toThrow('aborted');
    expect(g.snapshot()[0].queued).toBe(0);
    held.success();
    expect(g.snapshot()[0].inflight).toBe(0);
  });

  it('a cancelled run or a prompt that is too long does not count against the server', async () => {
    const g = makeGovernor(cfg({ breakerThreshold: 1 }), clock);
    const failing = (err: Error) => governModelClient({ model: 'm', complete: async () => { throw err; }, stream: async function* () { /* unused */ } }, 'LOCAL', {}, g);
    const aborted = AbortSignal.abort();
    await expect(failing(new Error('aborted')).complete({ messages: [], signal: aborted })).rejects.toThrow();
    await expect(failing(new ModelContextOverflowError(400, 'too long')).complete({ messages: [] })).rejects.toThrow();
    expect(g.snapshot()[0].circuit).toBe('closed');
    await expect(failing(new Error('boom')).complete({ messages: [] })).rejects.toThrow();
    expect(g.snapshot()[0].circuit).toBe('open');
  });
});

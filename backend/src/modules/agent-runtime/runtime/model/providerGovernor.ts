/**
 * Provider governance — capacity, backpressure, and a circuit breaker in FRONT
 * of every model backend.
 *
 * The run queue caps how many *runs* execute at once (per org, per project). But
 * many runs can target the SAME provider, and a self-hosted vLLM box or a
 * rate-limited frontier key has its own ceiling. Without a gate there, ten runs
 * fan their model calls at one endpoint simultaneously and it degrades for
 * everyone. This module is that gate, one per tier (LOCAL / SELF_HOSTED /
 * FRONTIER) and server address:
 *
 *   1. **Concurrency limit** — at most `maxConcurrent` in-flight requests per
 *      kind. Above it, a request WAITS for a slot (bounded), so a burst is
 *      smoothed instead of stampeding the backend.
 *   2. **Backpressure / admission control** — the wait queue is bounded
 *      (`maxQueue`). When it's full, further requests are refused *immediately*
 *      with `ProviderOverloadedError` rather than piling up unbounded latency.
 *   3. **Circuit breaker** — after `breakerThreshold` consecutive failures the
 *      circuit OPENS: requests fail fast with `ProviderUnavailableError` for
 *      `breakerCooldownMs`, giving a sick backend room to recover. Then it
 *      half-opens (one trial); a success closes it, a failure re-opens it.
 *
 * Deliberately in-process and per-replica: it protects each backend from THIS
 * process's fan-out, which is where the stampede originates. A cluster-wide
 * limiter (shared token bucket in Postgres/Redis) is a future phase — noted in
 * docs/modules/CONCURRENCY.md, not silently implied here.
 *
 * The governor is config-driven and defaults to **unlimited** (transparent) so
 * existing deployments and tests see no behavior change until a cap is set.
 */
import type { ModelProviderKind } from './modelProviders';
import { ModelError } from './errors';
import { endpointFor } from './modelHealth';
import type { ModelClient, CompletionRequest, ModelResponse, ModelStreamChunk } from './types';
import {
  recordProviderInflight,
  recordProviderAdmissionBlock,
  recordProviderCircuit,
} from '../../../../observability/metrics';

/** Refused because the provider's concurrency + wait queue are both full. */
export class ProviderOverloadedError extends Error {
  readonly code = 'PROVIDER_OVERLOADED';
  constructor(public readonly providerKind: string) {
    super(`provider ${providerKind} is at capacity (concurrency + queue full) — try again shortly`);
    this.name = 'ProviderOverloadedError';
  }
}

/** Refused because the provider's circuit breaker is open (recent failures). */
export class ProviderUnavailableError extends Error {
  readonly code = 'PROVIDER_UNAVAILABLE';
  constructor(public readonly providerKind: string) {
    super(`provider ${providerKind} circuit is open (too many recent failures) — shedding load while it recovers`);
    this.name = 'ProviderUnavailableError';
  }
}

export interface GovernorConfig {
  /** Max concurrent in-flight requests. null/0 = unlimited (no gating). */
  maxConcurrent: number | null;
  /** Max requests allowed to WAIT for a slot before we shed with overload. */
  maxQueue: number;
  /** Consecutive failures that trip the breaker open. */
  breakerThreshold: number;
  /** How long the breaker stays open before a half-open trial (ms). */
  breakerCooldownMs: number;
}

export const DEFAULT_GOVERNOR_CONFIG: GovernorConfig = {
  maxConcurrent: null,
  maxQueue: 100,
  breakerThreshold: 5,
  breakerCooldownMs: 30_000,
};

/** Map a provider kind to the env token used in its config keys. */
function envToken(kind: ModelProviderKind): string {
  return kind === 'SELF_HOSTED' ? 'SELFHOSTED' : kind;
}

function intFromEnv(env: NodeJS.ProcessEnv, key: string): number | null {
  const raw = env[key];
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

/**
 * Resolve a kind's governor config from env. Per-kind key wins over the global
 * default; unset = unlimited concurrency.
 *
 *   LUMEY_<KIND>_MAX_CONCURRENT   e.g. LUMEY_FRONTIER_MAX_CONCURRENT (or the
 *                                 per-org DB value, overlaid onto this key)
 *   LUMEY_PROVIDER_MAX_CONCURRENT global fallback for every kind
 *   LUMEY_PROVIDER_MAX_QUEUE / _BREAKER_THRESHOLD / _BREAKER_COOLDOWN_MS
 */
export function governorConfigFromEnv(kind: ModelProviderKind, env: NodeJS.ProcessEnv = process.env): GovernorConfig {
  const perKind = intFromEnv(env, `LUMEY_${envToken(kind)}_MAX_CONCURRENT`);
  const global = intFromEnv(env, 'LUMEY_PROVIDER_MAX_CONCURRENT');
  const maxConcurrent = perKind ?? global ?? DEFAULT_GOVERNOR_CONFIG.maxConcurrent;
  return {
    maxConcurrent: maxConcurrent && maxConcurrent > 0 ? maxConcurrent : null,
    maxQueue: intFromEnv(env, 'LUMEY_PROVIDER_MAX_QUEUE') ?? DEFAULT_GOVERNOR_CONFIG.maxQueue,
    breakerThreshold: intFromEnv(env, 'LUMEY_PROVIDER_BREAKER_THRESHOLD') ?? DEFAULT_GOVERNOR_CONFIG.breakerThreshold,
    breakerCooldownMs: intFromEnv(env, 'LUMEY_PROVIDER_BREAKER_COOLDOWN_MS') ?? DEFAULT_GOVERNOR_CONFIG.breakerCooldownMs,
  };
}

interface KindState {
  readonly kind: ModelProviderKind;
  inflight: number;
  waiters: Array<() => void>;
  consecutiveFailures: number;
  /** Epoch ms until which the circuit stays open; 0 = closed. */
  openUntil: number;
  /** True once a half-open trial is in flight (only one allowed). */
  halfOpenTrial: boolean;
}

export interface ProviderPressure {
  kind: ModelProviderKind;
  inflight: number;
  queued: number;
  maxConcurrent: number | null;
  /** closed | open | half-open */
  circuit: 'closed' | 'open' | 'half-open';
  /** True when inflight has reached the configured cap. */
  saturated: boolean;
}

/** A handle returned by acquire(); call exactly one of these when the call ends. */
export interface Lease {
  /** The request succeeded — resets the failure streak, frees the slot. */
  success(): void;
  /** The request failed — advances the breaker, frees the slot. */
  failure(): void;
  /** Cancelled by us: says nothing about the provider, so only frees the slot. */
  release(): void;
}

/**
 * Per-kind capacity + breaker state, in one process. Construct with a clock so
 * tests are deterministic; production uses `Date.now`.
 */
export class ProviderGovernor {
  /** Per server, not per tier: one organization's sick server must not block another's. */
  private readonly state = new Map<string, KindState>();

  constructor(
    private readonly resolveConfig: (kind: ModelProviderKind, env: NodeJS.ProcessEnv) => GovernorConfig = governorConfigFromEnv,
    private readonly now: () => number = Date.now,
  ) {}

  private stateFor(kind: ModelProviderKind, env: NodeJS.ProcessEnv): KindState {
    const key = `${kind}|${endpointFor(kind, env).baseUrl ?? ''}`;
    let s = this.state.get(key);
    if (!s) {
      s = { kind, inflight: 0, waiters: [], consecutiveFailures: 0, openUntil: 0, halfOpenTrial: false };
      this.state.set(key, s);
    }
    return s;
  }

  private circuitPhase(s: KindState): 'closed' | 'open' | 'half-open' {
    if (s.openUntil === 0) return 'closed';
    return this.now() < s.openUntil ? 'open' : 'half-open';
  }

  /**
   * Acquire a slot for one request to `kind`. Resolves with a {@link Lease}
   * when admitted; rejects with {@link ProviderUnavailableError} (circuit open)
   * or {@link ProviderOverloadedError} (concurrency + queue full).
   */
  async acquire(kind: ModelProviderKind, env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): Promise<Lease> {
    const cfg = this.resolveConfig(kind, env);
    const s = this.stateFor(kind, env);
    const phase = this.circuitPhase(s);

    // Circuit breaker: open → fail fast. half-open → allow exactly one trial.
    if (phase === 'open') {
      recordProviderAdmissionBlock(kind, 'circuit_open');
      throw new ProviderUnavailableError(kind);
    }
    if (phase === 'half-open') {
      if (s.halfOpenTrial) {
        recordProviderAdmissionBlock(kind, 'circuit_open');
        throw new ProviderUnavailableError(kind);
      }
      s.halfOpenTrial = true; // this request is the probe
    }

    // Concurrency: admit immediately if there's a slot or no cap; else queue.
    if (cfg.maxConcurrent == null || s.inflight < cfg.maxConcurrent) {
      return this.admit(kind, s);
    }
    if (s.waiters.length >= cfg.maxQueue) {
      // If we just claimed the half-open trial but can't get a slot, release it
      // so the breaker isn't stuck half-open behind a full queue.
      if (phase === 'half-open') s.halfOpenTrial = false;
      recordProviderAdmissionBlock(kind, 'at_capacity');
      throw new ProviderOverloadedError(kind);
    }
    // Wait for a freed slot (FIFO). The slot is taken for us as it is freed, so a
    // newcomer cannot slip in between. A cancelled run leaves the queue at once.
    return new Promise<Lease>((resolve, reject) => {
      const take = () => {
        signal?.removeEventListener('abort', leave);
        resolve(this.admit(kind, s));
      };
      const leave = () => {
        const at = s.waiters.indexOf(take);
        if (at === -1) return;
        s.waiters.splice(at, 1);
        if (phase === 'half-open') s.halfOpenTrial = false;
        reject(new Error('model request aborted'));
      };
      s.waiters.push(take);
      if (signal?.aborted) leave();
      else signal?.addEventListener('abort', leave, { once: true });
    });
  }

  private admit(kind: ModelProviderKind, s: KindState): Lease {
    s.inflight += 1;
    recordProviderInflight(kind, 1);
    let settled = false;
    const release = (ok: boolean | null) => {
      if (settled) return;
      settled = true;
      s.inflight -= 1;
      recordProviderInflight(kind, -1);
      if (ok === null) s.halfOpenTrial = false; // let the next request be the trial
      else if (ok) this.onSuccess(kind, s);
      else this.onFailure(kind, s);
      // Hand the freed slot to the next waiter, if any.
      const next = s.waiters.shift();
      if (next) next();
    };
    return { success: () => release(true), failure: () => release(false), release: () => release(null) };
  }

  private onSuccess(kind: ModelProviderKind, s: KindState): void {
    s.consecutiveFailures = 0;
    if (s.openUntil !== 0) {
      // A half-open trial succeeded — close the circuit.
      s.openUntil = 0;
      s.halfOpenTrial = false;
      recordProviderCircuit(kind, false);
    }
  }

  private onFailure(kind: ModelProviderKind, s: KindState): void {
    const cfg = this.resolveConfig(kind, process.env);
    s.consecutiveFailures += 1;
    if (s.halfOpenTrial) {
      // The probe failed — re-open for another cooldown.
      s.halfOpenTrial = false;
      s.openUntil = this.now() + cfg.breakerCooldownMs;
      recordProviderCircuit(kind, true);
      return;
    }
    if (s.openUntil === 0 && s.consecutiveFailures >= cfg.breakerThreshold) {
      s.openUntil = this.now() + cfg.breakerCooldownMs;
      recordProviderCircuit(kind, true);
    }
  }

  /** Current pressure across all kinds that have been touched — for the ops API. */
  snapshot(env: NodeJS.ProcessEnv = process.env): ProviderPressure[] {
    const out: ProviderPressure[] = [];
    for (const s of this.state.values()) {
      const { kind } = s;
      const cfg = this.resolveConfig(kind, env);
      out.push({
        kind,
        inflight: s.inflight,
        queued: s.waiters.length,
        maxConcurrent: cfg.maxConcurrent,
        circuit: this.circuitPhase(s),
        saturated: cfg.maxConcurrent != null && s.inflight >= cfg.maxConcurrent,
      });
    }
    return out;
  }
}

/** Process-wide governor singleton — one capacity/breaker state per replica. */
export const providerGovernor = new ProviderGovernor();

/**
 * Report a failed call. The breaker is about a sick provider: a run we cancelled is
 * not one, and a provider that answers "your prompt is too long" is alive and well.
 */
function settleFailure(lease: Lease, err: unknown, signal?: AbortSignal): void {
  if (signal?.aborted) lease.release();
  else if (err instanceof ModelError && !err.retryable && err.status !== undefined && err.status !== 401 && err.status !== 403) lease.success();
  else lease.failure();
}

/**
 * Wrap a ModelClient so every `complete`/`stream` acquires a provider slot
 * first (capacity + breaker) and reports the outcome to the breaker. Transparent
 * when the kind has no cap configured — same client behavior, just observed.
 *
 * A refused admission surfaces as a thrown `ProviderOverloadedError` /
 * `ProviderUnavailableError` — the loop treats it like any other model error
 * (records it, ends/pauses the run) rather than silently stalling. This is the
 * graceful-degradation contract: when a backend is saturated or sick, runs
 * targeting it fail fast and loud instead of dragging the whole fleet down.
 */
export function governModelClient(
  base: ModelClient,
  kind: ModelProviderKind,
  env: NodeJS.ProcessEnv = process.env,
  governor: ProviderGovernor = providerGovernor,
): ModelClient {
  return {
    model: base.model,
    limits: base.limits,
    providerKind: base.providerKind ?? kind,
    async complete(req: CompletionRequest): Promise<ModelResponse> {
      const lease = await governor.acquire(kind, env, req.signal);
      try {
        const res = await base.complete(req);
        lease.success();
        return res;
      } catch (err) {
        settleFailure(lease, err, req.signal);
        throw err;
      }
    },
    async *stream(req: CompletionRequest): AsyncIterable<ModelStreamChunk> {
      const lease = await governor.acquire(kind, env, req.signal);
      let failure: { err: unknown } | null = null;
      try {
        yield* base.stream(req);
      } catch (err) {
        failure = { err };
        throw err;
      } finally {
        // finally (not a post-yield call) so the slot is released even when the
        // consumer breaks out of the iteration early — otherwise a `.return()`
        // on the generator would skip the release and leak the provider slot.
        if (failure) settleFailure(lease, failure.err, req.signal);
        else lease.success();
      }
    },
  };
}

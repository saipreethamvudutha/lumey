/**
 * Failure-injection helpers for the hardening test program.
 *
 * A scriptable fake `ModelClient` (and small utilities) so tests can drive the
 * provider governor, routing, factory, and loop through failure modes that are
 * otherwise hard to reproduce: a backend that errors, one that hangs until
 * cancelled, one that fails N times then recovers, or one that blocks on a gate
 * until the test releases it (to exercise concurrency/queueing deterministically).
 *
 * Deliberately dependency-free and synchronous where possible so the tests stay
 * deterministic — no real network, no timers unless the test opts in.
 */
import type {
  ModelClient,
  CompletionRequest,
  ModelResponse,
  ModelStreamChunk,
} from '../modules/agent-runtime/runtime/model/types';

/** A canned successful completion — override any field. */
export function fakeResponse(overrides: Partial<ModelResponse> = {}): ModelResponse {
  return {
    content: 'ok',
    toolCalls: [],
    finishReason: 'stop',
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    model: 'fake-model',
    ...overrides,
  };
}

/** A manual latch: a promise the test resolves/rejects when it chooses. */
export function latch(): { promise: Promise<void>; release: () => void; fail: (e: Error) => void } {
  let release!: () => void;
  let fail!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    release = res;
    fail = (e) => rej(e);
  });
  return { promise, release, fail };
}

export interface FakeModelClientOptions {
  readonly model?: string;
  /** Called on every complete(); return a response, or throw to simulate failure. */
  readonly onComplete?: (req: CompletionRequest, callIndex: number) => Promise<ModelResponse> | ModelResponse;
  /** Called on every stream(); yields chunks, or throw to simulate failure. */
  readonly onStream?: (req: CompletionRequest, callIndex: number) => AsyncIterable<ModelStreamChunk>;
}

/**
 * A ModelClient whose behavior each call is fully under test control, with a
 * call counter so a test can say "fail the first 3 calls, then succeed".
 */
export class FakeModelClient implements ModelClient {
  readonly model: string;
  completeCalls = 0;
  streamCalls = 0;
  constructor(private readonly opts: FakeModelClientOptions = {}) {
    this.model = opts.model ?? 'fake-model';
  }

  async complete(req: CompletionRequest): Promise<ModelResponse> {
    const i = this.completeCalls++;
    if (this.opts.onComplete) return this.opts.onComplete(req, i);
    return fakeResponse({ model: this.model });
  }

  async *stream(req: CompletionRequest): AsyncIterable<ModelStreamChunk> {
    const i = this.streamCalls++;
    if (this.opts.onStream) {
      yield* this.opts.onStream(req, i);
      return;
    }
    yield { delta: 'ok', finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
  }
}

/** Always throws the given error — a backend that is down. */
export function alwaysFailsClient(err: Error, model = 'down-model'): FakeModelClient {
  return new FakeModelClient({
    model,
    onComplete: () => {
      throw err;
    },
    onStream: () => {
      throw err;
    },
  });
}

/** Fails the first `n` calls with `err`, then succeeds — a backend that recovers. */
export function recoversAfterClient(n: number, err: Error, model = 'flaky-model'): FakeModelClient {
  return new FakeModelClient({
    model,
    onComplete: (_req, i) => {
      if (i < n) throw err;
      return fakeResponse({ model });
    },
  });
}

/**
 * A client whose complete() blocks on a shared latch until the test releases it
 * — lets a test hold N requests "in flight" to exercise concurrency caps and the
 * admission queue deterministically (no timers, no races).
 */
export function blockingClient(gate: Promise<void>, model = 'slow-model'): FakeModelClient {
  return new FakeModelClient({
    model,
    onComplete: async () => {
      await gate;
      return fakeResponse({ model });
    },
  });
}

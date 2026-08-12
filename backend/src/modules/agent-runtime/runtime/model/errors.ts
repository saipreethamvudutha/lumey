/**
 * Typed model-client failures. Every error carries a `retryable` flag so the
 * LoopController (M2.7) can back off on transient faults and fail fast on
 * permanent ones, and an optional HTTP `status` for diagnostics/trace. The
 * client never throws a bare string or a raw `fetch` error — callers always get
 * one of these.
 */

function truncate(body: string, max = 300): string {
  return body.length > max ? `${body.slice(0, max)}…` : body;
}

export class ModelError extends Error {
  /** Whether a back-off retry could plausibly succeed. */
  readonly retryable: boolean;
  /** HTTP status, when the failure came from an HTTP response. */
  readonly status?: number;

  constructor(message: string, opts: { retryable: boolean; status?: number; cause?: unknown }) {
    super(message);
    this.name = new.target.name;
    this.retryable = opts.retryable;
    this.status = opts.status;
    if (opts.cause !== undefined) {
      (this as { cause?: unknown }).cause = opts.cause;
    }
  }
}

/** 401/403 — bad/missing credentials. Never retried. */
export class ModelAuthError extends ModelError {
  constructor(status: number) {
    super(`model auth failed (${status})`, { retryable: false, status });
  }
}

/** 429 — rate limited. Retried with back-off. */
export class ModelRateLimitError extends ModelError {
  constructor(status = 429) {
    super('model rate limited', { retryable: true, status });
  }
}

/** 5xx — backend down/overloaded. Retried with back-off. */
export class ModelUnavailableError extends ModelError {
  constructor(status: number) {
    super(`model backend unavailable (${status})`, { retryable: true, status });
  }
}

/** 4xx other than 401/403/429 — the request itself is bad. Never retried. */
export class ModelRequestError extends ModelError {
  constructor(status: number, body?: string) {
    super(`model rejected request (${status})${body ? `: ${truncate(body)}` : ''}`, {
      retryable: false,
      status,
    });
  }
}

/** Client-side timeout (our deadline, not the caller's cancel). Retried. */
export class ModelTimeoutError extends ModelError {
  constructor(ms: number) {
    super(`model request timed out after ${ms}ms`, { retryable: true });
  }
}

/** Transport-level failure (DNS, connection reset, …). Retried. */
export class ModelTransportError extends ModelError {
  constructor(cause: unknown) {
    super(`model transport error: ${cause instanceof Error ? cause.message : String(cause)}`, {
      retryable: true,
      cause,
    });
  }
}

/** A 2xx response we couldn't make sense of (no choices, bad JSON). Never retried. */
/** The org/agent frontier budget is exhausted — the run must stop cleanly,
 *  not retry (retrying can't make budget appear). Enforced mid-run (PR6+). */
export class ModelBudgetError extends ModelError {
  constructor(reason: string) {
    super(`frontier budget exhausted: ${reason}`, { retryable: false });
  }
}

export class ModelProtocolError extends ModelError {
  constructor(message: string) {
    super(`model protocol error: ${message}`, { retryable: false });
  }
}

/**
 * Did the provider reject the request because the MODEL's tool call was
 * malformed — rather than because our request was wrong?
 *
 * The distinction matters because the two need opposite responses. A bad
 * request from us is a bug and must fail loudly. A bad tool call from the model
 * is ordinary model error, and this runtime's whole design is that such errors
 * become DATA the agent reads and corrects — except it cannot here, because
 * providers that validate tool calls server-side (Groq) reject the entire
 * request, so the runtime never receives the call to turn into data.
 *
 * That single difference has been the dominant cause of lost work in this
 * codebase: 22+ eval samples died as `not-run`, in three separate shapes —
 * unknown parameters (`read_file` with `line_start`), missing required ones
 * (`bash` with no `command`), and invented tools (`repo_browser.*`).
 *
 * Detection is deliberately narrow: a 4xx whose body names tool-call
 * validation. It matches the phrasing Groq uses and the OpenAI-style
 * `tool_use_failed` code. A provider that phrases it differently simply falls
 * through to the existing behaviour (the run fails honestly), which is the safe
 * direction — a false positive here would retry a request that is genuinely
 * our fault, forever.
 */
export function isMalformedToolCallRejection(err: unknown): boolean {
  if (!(err instanceof ModelError)) return false;
  if (err.status === undefined || err.status < 400 || err.status >= 500) return false;
  const m = err.message.toLowerCase();
  return (
    m.includes('tool call validation failed') ||
    m.includes('tool_use_failed') ||
    (m.includes('tool') && m.includes('did not match schema'))
  );
}

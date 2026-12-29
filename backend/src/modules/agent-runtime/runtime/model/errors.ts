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

/**
 * 429 — rate limited. Retried with back-off.
 *
 * `retryAfterMs` carries what the PROVIDER said to wait, when it said anything.
 * Without it the client falls back to its exponential back-off, which is tuned
 * for a transient blip (250ms, 500ms) and is useless against a token-bucket
 * limit: Groq's free tier allows 8,000 tokens per MINUTE, so an agentic run
 * that resends its transcript each turn exhausts the bucket mid-flight and
 * needs ~a minute of refill. Three sub-second retries all fail, and a run that
 * was seven turns deep dies with nothing to show.
 */
export class ModelRateLimitError extends ModelError {
  /** Provider-stated wait before retrying, in ms, when the response said so. */
  readonly retryAfterMs?: number;

  constructor(status = 429, retryAfterMs?: number) {
    super(
      retryAfterMs ? `model rate limited (retry after ${Math.round(retryAfterMs)}ms)` : 'model rate limited',
      { retryable: true, status },
    );
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Parse the wait a provider asks for. Handles both conventions seen in the
 * wild: `retry-after` in whole seconds (RFC 7231) and Groq's
 * `x-ratelimit-reset-*` duration strings (`1m30s`, `547ms`, `12.5s`).
 *
 * Returns undefined when nothing usable is present, so the caller keeps its
 * own back-off rather than inventing a delay.
 */
export function parseRetryAfterMs(headers?: {
  get(name: string): string | null;
} | null): number | undefined {
  // Defensive because this runs INSIDE error classification: throwing here
  // would replace the provider's real error with a TypeError about headers,
  // which is the worst possible place to lose the diagnosis.
  if (!headers || typeof headers.get !== 'function') return undefined;
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter.trim());
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  }
  // Prefer whichever bucket is further from refilling — waiting for the shorter
  // one would just fail again on the other.
  let longest: number | undefined;
  for (const name of ['x-ratelimit-reset-tokens', 'x-ratelimit-reset-requests']) {
    const ms = parseDuration(headers.get(name));
    if (ms !== undefined && (longest === undefined || ms > longest)) longest = ms;
  }
  return longest;
}

/**
 * `1m30s` / `12.5s` / `547ms` / bare `30` (seconds) → milliseconds.
 *
 * Hand-scanned rather than matched with a regex, following `leadingBinary`'s
 * precedent in the command guardrail: the nested quantifier a duration pattern
 * needs is exactly what the ReDoS lint refuses, and this parser is fed a header
 * from a remote server. A linear scan has no backtracking surface at all, so
 * there is nothing to reason about.
 *
 * Anything it does not fully understand yields undefined, so the caller keeps
 * its own back-off rather than acting on a half-read value.
 */
function parseDuration(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const text = raw.trim().toLowerCase();
  const isDigit = (c: string) => c >= '0' && c <= '9';
  const isAlpha = (c: string) => c >= 'a' && c <= 'z';

  let i = 0;
  let total = 0;
  let matched = false;

  while (i < text.length) {
    const numStart = i;
    while (i < text.length && isDigit(text[i])) i++;
    if (i < text.length && text[i] === '.') {
      i++;
      while (i < text.length && isDigit(text[i])) i++;
    }
    if (i === numStart) {
      i++; // not a number here — skip a character and keep looking
      continue;
    }
    const value = Number(text.slice(numStart, i));
    if (!Number.isFinite(value)) return undefined;

    let unit = '';
    while (i < text.length && isAlpha(text[i])) unit += text[i++];

    const multiplier =
      unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : unit === '' ? 1000 : null;
    // An unrecognised unit means this is not a duration at all (an HTTP-date,
    // say). Guessing would be worse than declining.
    if (multiplier === null) return undefined;

    total += value * multiplier;
    matched = true;
  }
  return matched ? total : undefined;
}

/** 5xx — backend down/overloaded. Retried with back-off. */
export class ModelUnavailableError extends ModelError {
  constructor(status: number, body?: string) {
    super(`model backend unavailable (${status})${body?.trim() ? `: ${truncate(body)}` : ''}`, { retryable: true, status });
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

/**
 * The model kept writing the same thing until its server stopped it. The server is fine, and
 * the same prompt would most likely end the same way, so the loop changes something first.
 */
export class ModelRepeatingError extends ModelError {
  constructor(status: number, body?: string) {
    super(`the model got stuck repeating itself${body ? `: ${truncate(body)}` : ''}`, { retryable: false, status });
  }
}

export const saysRepeating = (body: string): boolean => /repeat limit reached/i.test(body);

/**
 * The prompt is longer than the model's window. Sending it again cannot help, but a
 * shorter prompt can, so the loop compacts and tries once more.
 */
export class ModelContextOverflowError extends ModelRequestError {}

/** How servers say "too long": Ollama and llama.cpp, OpenAI, vLLM, Anthropic. */
const OVERFLOW_PHRASES = ['available context size', 'context_length_exceeded', 'maximum context length', 'prompt is too long', 'exceeds the context', 'input length'];
export function saysContextOverflow(status: number, body: string): boolean {
  const text = body.toLowerCase();
  return (status === 400 || status === 413) && OVERFLOW_PHRASES.some((p) => text.includes(p));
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
  constructor(reason: string, what = 'frontier budget exhausted: ') {
    super(`${what}${reason}`, { retryable: false });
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
/** A model server that could not read the tool call its own model wrote. Some report this as a 500, as if they were down. */
export function saysBadToolCall(body: string): boolean {
  return /(error|failed|unable|invalid)[^\n]{0,40}pars[^\n]{0,40}tool[ _-]?call|invalid tool[ _-]?call/i.test(body);
}

export function isMalformedToolCallRejection(err: unknown): boolean {
  if (!(err instanceof ModelError)) return false;
  if (err.status === undefined || err.status < 400) return false;
  const m = err.message.toLowerCase();
  if (saysBadToolCall(m)) return true;
  if (err.status >= 500) return false;
  return (
    m.includes('tool call validation failed') ||
    m.includes('tool_use_failed') ||
    (m.includes('tool') && m.includes('did not match schema'))
  );
}

/**
 * The ModelClient contract — the only place the in-house runtime touches an
 * inference backend. One method does the work: `complete(req) → ModelResponse`,
 * with `stream(req)` for token-by-token UI rendering.
 *
 * Deliberately model-agnostic: nothing here names a model family or a vendor.
 * A model is a *dependency* (config: a URL + a model id); the runtime is ours.
 * The wire format we speak is the OpenAI-compatible chat-completions shape that
 * local servers (vLLM, Ollama, llama.cpp) and frontier gateways all expose — so
 * one client serves both `LocalModelClient` and `FrontierModelClient`.
 */

/** Conversation roles, following the OpenAI-compatible chat wire format. */
export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ChatMessage {
  readonly role: ChatRole;
  /** Text content. Empty string is valid (e.g. an assistant turn that is purely tool calls). */
  readonly content: string;
  /** Present on assistant messages that invoked tools. */
  readonly toolCalls?: readonly ModelToolCall[];
  /** Present on `tool` messages — the id of the call this result answers. */
  readonly toolCallId?: string;
  /** Optional name (the tool's name on `tool` messages). */
  readonly name?: string;
}

/**
 * A tool the model may call. `parameters` is a JSON-Schema object; the runtime
 * (ToolRunner, M2.5) owns validating the model's arguments against it. The
 * schema is runtime-neutral — no vendor wrapper leaks through this type.
 */
export interface ToolSchema {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

/**
 * A tool call the model emitted. `arguments` is the raw JSON string exactly as
 * the model produced it — parsing + schema validation is ToolRunner's job, not
 * the transport's, so a malformed call is a guardrail decision, not a parse crash.
 */
export interface ModelToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
  /**
   * Opaque, provider-specific data attached to the call that MUST be echoed
   * back verbatim on the next turn. We never interpret it — it round-trips.
   *
   * Gemini 3.x is why this exists: its thinking models return a
   * `thought_signature` inside `extra_content`, and the API hard-rejects a
   * follow-up turn whose function call omits it ("Function call is missing a
   * thought_signature… required for tools to work correctly"). Dropping it
   * silently degrades a run to empty assistant replies. Harmless for
   * providers that don't send it — absent in, absent out.
   */
  readonly providerExtra?: unknown;
}

/** Why the model stopped. Mapped from the backend's `finish_reason`. */
export type FinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'unknown';

export interface TokenUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  /**
   * Prompt tokens served from the provider's cache — a **subset of**
   * `promptTokens`, never additional to it (the OpenAI-compatible convention,
   * `prompt_tokens_details.cached_tokens`).
   *
   * Absent means the provider reported no cache detail at all; `0` means it
   * reported none cached. Both cost the same, but only the second is evidence
   * that caching is wired and simply didn't hit.
   */
  readonly cachedInputTokens?: number;
}

export interface CompletionRequest {
  readonly messages: readonly ChatMessage[];
  /** Tools the model may call this turn. */
  readonly tools?: readonly ToolSchema[];
  /** Force / forbid / free-choice tool use. Default backend behaviour when omitted. */
  readonly toolChoice?: 'auto' | 'none' | 'required';
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly stop?: readonly string[];
  /** Cooperative cancellation — wired to the run's cancel path by the LoopController (M2.7). */
  readonly signal?: AbortSignal;
}

export interface ModelResponse {
  /** Assistant text; may be empty when the turn is purely tool calls. */
  readonly content: string;
  readonly toolCalls: readonly ModelToolCall[];
  readonly finishReason: FinishReason;
  readonly usage: TokenUsage;
  /** The model the backend reports it actually served. */
  readonly model: string;
}

/** One incremental fragment of a streamed tool call (OpenAI wire shape). */
export interface ModelToolCallDelta {
  /** Which call in the turn this fragment belongs to (calls stream interleaved). */
  readonly index: number;
  /** Set on the fragment that opens the call. */
  readonly id?: string;
  readonly name?: string;
  /** Incremental slice of the call's JSON arguments. */
  readonly argumentsDelta?: string;
  /** Opaque provider data to round-trip — see {@link ModelToolCall.providerExtra}. */
  readonly providerExtra?: unknown;
}

/** One incremental slice of a streamed completion. */
export interface ModelStreamChunk {
  /** Incremental assistant text for this chunk (may be empty). */
  readonly delta: string;
  /** Incremental tool-call fragments carried by this chunk, if any. */
  readonly toolCallDeltas?: readonly ModelToolCallDelta[];
  /** Set on the terminal chunk. */
  readonly finishReason?: FinishReason;
  /** Usage, when the backend reports it in the stream (stream_options.include_usage). */
  readonly usage?: TokenUsage;
}

export interface ModelClient {
  /** The model id this client is configured to request. */
  readonly model: string;
  /** A full, buffered completion — the path the agentic loop uses for tool-calling turns. */
  complete(req: CompletionRequest): Promise<ModelResponse>;
  /** Token-by-token streaming — for live UI rendering of assistant text. */
  stream(req: CompletionRequest): AsyncIterable<ModelStreamChunk>;
}

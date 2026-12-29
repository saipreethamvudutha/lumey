/**
 * streamComplete — a buffered completion that ALSO surfaces assistant text as
 * it arrives. This is the seam that lets the agentic loop stream "like Claude"
 * without giving up any of the buffered path's correctness:
 *
 *   - the return value is a full {@link ModelResponse} (content + assembled
 *     tool calls + finishReason + usage), so the loop's tool dispatch and
 *     budget accounting are untouched;
 *   - `onDelta` fires with each incremental text slice — the caller forwards
 *     them wherever live UI lives (an ephemeral SSE event, never persisted);
 *   - **fallback**: if the stream fails BEFORE yielding anything (backend
 *     doesn't support streaming, rejects stream_options, immediate HTTP
 *     error), we quietly fall back to the buffered `complete()` — streaming is
 *     an experience upgrade, never a new failure mode. A MID-stream failure
 *     surfaces, same doctrine as `stream()` itself (no double-spend retries);
 *   - **usage fallback**: a backend that doesn't report usage in-stream gets a
 *     conservative estimate (the context engine's estimator), so the loop's
 *     token ceiling keeps functioning instead of silently counting zero.
 */
import { estimateMessagesTokens, estimateTokens } from '../context/tokens';
import { ModelBudgetError, ModelContextOverflowError, ModelTimeoutError } from './errors';
import type { CompletionRequest, FinishReason, ModelClient, ModelReasoning, ModelResponse, ModelToolCall, TokenUsage } from './types';

/** Mutable assembly state for one streamed tool call. */
interface CallAssembly {
  id: string;
  name: string;
  arguments: string;
  /** Opaque provider data to round-trip — see {@link ModelToolCall.providerExtra}. */
  providerExtra?: unknown;
}

export async function streamComplete(
  model: ModelClient,
  req: CompletionRequest,
  onDelta: (delta: string) => void,
): Promise<ModelResponse> {
  let yieldedAnything = false;
  let content = '';
  const calls = new Map<number, CallAssembly>();
  // Deliberately undefined until a terminal chunk actually says otherwise.
  // Defaulting to 'stop' asserted that the model chose to finish — a claim we
  // had not observed, and the exact claim a truncated stream makes falsely. The
  // loop ends a run on `toolCalls.length === 0`, which truncation satisfies by
  // accident, so a cut-off answer was recorded as a clean completion and a
  // reviewer saw half-finished work labelled done.
  let finishReason: FinishReason | undefined;
  let usage: TokenUsage | undefined;
  let reasoning: ModelReasoning | undefined;

  try {
    for await (const chunk of model.stream(req)) {
      yieldedAnything = true;
      if (chunk.delta) {
        content += chunk.delta;
        try {
          onDelta(chunk.delta);
        } catch {
          // A broken delta sink must never fail the completion.
        }
      }
      for (const d of chunk.toolCallDeltas ?? []) {
        const existing = calls.get(d.index) ?? { id: '', name: '', arguments: '' };
        if (d.id) existing.id = d.id;
        if (d.name) existing.name = d.name;
        if (d.argumentsDelta) existing.arguments += d.argumentsDelta;
        // Opaque provider data (Gemini thought_signature) — last fragment wins.
        if (d.providerExtra !== undefined) existing.providerExtra = d.providerExtra;
        calls.set(d.index, existing);
      }
      if (chunk.reasoningDelta) {
        reasoning = { ...chunk.reasoningDelta, text: (reasoning?.text ?? '') + chunk.reasoningDelta.text };
      }
      if (chunk.finishReason) finishReason = chunk.finishReason;
      if (chunk.usage) usage = chunk.usage;
    }
  } catch (err) {
    // Nothing arrived → the backend likely can't stream (or rejected
    // stream_options). The buffered path is the source of truth; use it.
    // Asking again without streaming only repeats some failures: the prompt does not
    // fit, the budget is spent, the run was cancelled, or our own server is too slow.
    const pointless =
      err instanceof ModelContextOverflowError ||
      err instanceof ModelBudgetError ||
      (err instanceof ModelTimeoutError && model.providerKind !== 'FRONTIER') ||
      req.signal?.aborted;
    if (!yieldedAnything && !pointless) return model.complete(req);
    throw err; // mid-stream failure: surface, don't double-spend
  }
  if (!yieldedAnything) return model.complete(req); // empty stream = unsupported

  // Assemble tool calls in index order; drop fragments that never got an
  // id+name (a malformed stream) rather than handing the loop a broken call.
  const toolCalls: ModelToolCall[] = [...calls.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, c]) => c)
    .filter((c) => c.id && c.name)
    .map((c) => ({
      id: c.id,
      name: c.name,
      arguments: c.arguments || '{}',
      ...(c.providerExtra !== undefined ? { providerExtra: c.providerExtra } : {}),
    }));

  if (!usage) {
    // Conservative estimate so budget ceilings keep working. Prompt side uses
    // the same estimator the context engine budgets with; completion side
    // covers both prose and tool-call JSON.
    const promptTokens = estimateMessagesTokens(req.messages);
    const completionTokens = estimateTokens(content + toolCalls.map((c) => c.arguments).join(''));
    usage = { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
  }

  // `unknown` is not a failure and does not block: the content and any complete
  // tool calls are still returned and still dispatched. It only stops the record
  // claiming a terminal reason nobody sent.
  return { content, toolCalls, finishReason: finishReason ?? 'unknown', usage, model: model.model, ...(reasoning ? { reasoning } : {}) };
}

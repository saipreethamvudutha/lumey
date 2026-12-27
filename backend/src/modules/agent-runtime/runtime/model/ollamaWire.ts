/**
 * Ollama's own chat API, translated to and from our neutral types.
 *
 * Used in place of its OpenAI-compatible route because only this one lets a request
 * set the context window, refuse a prompt that does not fit (`truncate: false`), and
 * keep the model loaded between turns.
 */
import { randomUUID } from 'crypto';
import type { ChatMessage, CompletionRequest, FinishReason, ModelLimits, ModelToolCall, TokenUsage } from './types';

/** Keep the model in memory between an agent's turns; loading one can take half a minute. */
const KEEP_ALIVE = '30m';

function asObject(rawArgs: string): Record<string, unknown> {
  try {
    const v = JSON.parse(rawArgs || '{}') as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {}; // the call was malformed; its tool result already says so
  }
}

function toMessage(m: ChatMessage, model: string): Record<string, unknown> {
  if (m.role === 'tool') return { role: 'tool', content: m.content, tool_call_id: m.toolCallId, ...(m.name ? { tool_name: m.name } : {}) };
  if (m.role !== 'assistant' || !m.toolCalls?.length) return { role: m.role, content: m.content };
  return {
    role: 'assistant',
    content: m.content,
    ...(m.reasoning?.model === model ? { thinking: m.reasoning.text } : {}),
    tool_calls: m.toolCalls.map((c) => ({ id: c.id, function: { name: c.name, arguments: asObject(c.arguments) } })),
  };
}

export function ollamaBody(model: string, req: CompletionRequest, limits: ModelLimits | null | undefined, stream: boolean): string {
  const reply = req.maxTokens ?? limits?.replyTokens;
  const temperature = req.temperature ?? limits?.temperature;
  return JSON.stringify({
    model,
    stream,
    truncate: false,
    keep_alive: KEEP_ALIVE,
    messages: req.messages.map((m) => toMessage(m, model)),
    ...(req.tools?.length && req.toolChoice !== 'none'
      ? { tools: req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })) }
      : {}),
    ...(req.responseSchema ? { format: req.responseSchema } : {}),
    options: {
      ...(limits ? { num_ctx: limits.contextWindow } : {}),
      ...(reply ? { num_predict: reply } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(req.stop?.length ? { stop: req.stop } : {}),
    },
  });
}

export interface OllamaReply {
  readonly content: string;
  readonly reasoning: string;
  readonly toolCalls: ModelToolCall[];
  readonly done: boolean;
  readonly finishReason?: FinishReason;
  readonly usage?: TokenUsage;
  readonly model?: string;
  readonly error?: string;
}

/** One JSON object from `/api/chat`: a whole reply, or one line of a stream. */
export function parseOllamaReply(raw: unknown): OllamaReply {
  const r = (raw ?? {}) as Record<string, unknown>;
  const m = (r.message ?? {}) as Record<string, unknown>;
  const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
  const toolCalls = (Array.isArray(m.tool_calls) ? (m.tool_calls as Record<string, unknown>[]) : []).flatMap((c): ModelToolCall[] => {
    const fn = c.function as { name?: unknown; arguments?: unknown } | undefined;
    if (typeof fn?.name !== 'string' || !fn.name) return [];
    return [{
      // Ids must differ across turns, so never fall back to the position.
      id: typeof c.id === 'string' && c.id ? c.id : `call_${randomUUID()}`,
      name: fn.name,
      arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
    }];
  });
  const done = r.done === true;
  const input = num(r.prompt_eval_count);
  const output = num(r.eval_count);
  return {
    content: typeof m.content === 'string' ? m.content : '',
    reasoning: typeof m.thinking === 'string' ? m.thinking : '',
    toolCalls,
    done,
    ...(done ? { finishReason: r.done_reason === 'stop' || r.done_reason === 'length' ? r.done_reason : 'unknown' } : {}),
    ...(done && input + output > 0
      ? {
          usage: {
            promptTokens: input,
            completionTokens: output,
            totalTokens: input + output,
            ...(typeof r.prompt_eval_cached_count === 'number' ? { cachedInputTokens: Math.min(r.prompt_eval_cached_count, input) } : {}),
          },
        }
      : {}),
    ...(typeof r.model === 'string' ? { model: r.model } : {}),
    ...(typeof r.error === 'string' ? { error: r.error } : {}),
  };
}

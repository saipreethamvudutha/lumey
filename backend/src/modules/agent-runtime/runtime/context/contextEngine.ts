/**
 * ContextEngine — assembles the prompt for each model turn and keeps it within a
 * token budget. Token efficiency lives here; three levers, in order:
 *
 *   1. **Prefix-stable assembly** — the system prompt is byte-identical every
 *      turn and always message[0]; new material is *appended* to the transcript,
 *      never folded into the prefix. Stable leading bytes are what let prompt /
 *      KV caches hit instead of re-encoding the whole context each turn.
 *   2. **Context editing** — a single tool result can't dominate the window:
 *      oversized `tool` outputs are clipped to a cap with an elision marker.
 *   3. **Compaction** — when the assembled prompt would exceed the budget, the
 *      oldest turns are summarized into one note while the most recent turns are
 *      kept verbatim. The note is then kept as it is until the budget runs out
 *      again: rewriting it every turn would cost a model call per turn and make
 *      the server re-read the whole prompt each time. The summarizer is pluggable (a model-backed one in the
 *      loop; a deterministic structural one by default, so this is testable
 *      without a model).
 *
 * Wire-safety: compaction never leaves an orphan `tool` message (one whose
 * `assistant` tool-call got summarized away) at the head of the kept window.
 * Under extreme budget pressure the kept window may therefore shrink to
 * nothing, leaving the summary alone — that is deliberate. A prompt the
 * provider rejects carries less than one carrying only the summary, so
 * wire-validity outranks the "keep at least one message" floor.
 * Proven by `contextEngine.property.test.ts`, which is what found the case
 * where it did not hold.
 */
import type { ChatMessage, ModelLimits } from '../model/types';
import { configuredPromptTokens } from '../model/modelRuntime';
import { estimateMessagesTokens } from './tokens';
import { fenceUntrusted, PERSON_MESSAGE } from '../security/untrustedContent';

export interface ContextEngineConfig {
  /** Token ceiling for the assembled prompt (leave headroom for the reply). Default 24_000. */
  readonly maxTokens?: number;
  /** Keep at least this many of the most recent transcript messages verbatim. Default 8. */
  readonly keepRecent?: number;
  /** Per-message char cap for `tool` results (context editing). Default 8_000. */
  readonly toolResultCap?: number;
  /** Optional model-backed summarizer for compaction; falls back to a structural summary. */
  readonly summarize?: (older: ChatMessage[]) => Promise<string>;
  /** Injectable token estimator (a real tokenizer can replace the heuristic). */
  readonly estimate?: (messages: readonly ChatMessage[]) => number;
  /**
   * Stable context inserted right after the system prompt and before the
   * transcript — the task brief and recalled cross-run memories. Identical every turn within a
   * run (so still cache-friendly) and never compacted.
   */
  readonly preamble?: readonly ChatMessage[];
  /** Tokens sent beside the messages (the tool descriptions), which use the window too. */
  readonly overheadTokens?: number;
}

/** After compacting, aim for this share of the budget, so the next turns fit without compacting again. */
const COMPACT_TO = 0.6;
/** ...while keeping at least this many recent messages if they fit at all. */
const COMPACT_KEEP = 4;
const MAX_SCALE = 6;
/** People's own messages kept word for word when the rest is compacted. */
const KEEP_MESSAGES = 5;
const KEEP_MESSAGE_CHARS = 1_200;

/** Most characters of one tool result to keep: what the stored transcript holds anyway. */
const MAX_TOOL_RESULT_CHARS = 32_000;

/** Fit the engine to a model: its real window when known, else the operator's number. */
export function budgetFor(limits: ModelLimits | undefined): Pick<ContextEngineConfig, 'maxTokens' | 'toolResultCap'> {
  const maxTokens = limits?.promptTokens ?? configuredPromptTokens();
  if (!maxTokens) return {};
  // The cap is in characters. At about three a token, this lets one result (a file, a
  // test log) fill a quarter of the prompt: enough to read real files whole, not enough
  // to crowd out the rest of the conversation.
  return { maxTokens, toolResultCap: Math.min(MAX_TOOL_RESULT_CHARS, Math.floor((maxTokens / 4) * 3)) };
}

interface Compaction {
  /** How many leading transcript messages the note stands for. */
  readonly upTo: number;
  /** The last of them, to notice when a different transcript is passed in. */
  readonly last: ChatMessage;
  readonly summary: string;
}

const DEFAULTS = { maxTokens: 24_000, keepRecent: 8, toolResultCap: 8_000 } as const;

export class ContextEngine {
  private readonly system: string;
  private maxTokens: number;
  private readonly keepRecent: number;
  private toolResultCap: number;
  private readonly summarize?: (older: ChatMessage[]) => Promise<string>;
  private readonly estimate: (messages: readonly ChatMessage[]) => number;
  private readonly preamble: readonly ChatMessage[];
  private readonly overhead: number;
  /** Real tokens per estimated token, learned from what the server reports. */
  private scale = 1;
  private compaction: Compaction | null = null;

  constructor(systemPrompt: string, cfg: ContextEngineConfig = {}) {
    this.system = systemPrompt;
    this.maxTokens = cfg.maxTokens ?? DEFAULTS.maxTokens;
    this.keepRecent = cfg.keepRecent ?? DEFAULTS.keepRecent;
    this.toolResultCap = cfg.toolResultCap ?? DEFAULTS.toolResultCap;
    this.summarize = cfg.summarize;
    this.estimate = cfg.estimate ?? estimateMessagesTokens;
    this.preamble = cfg.preamble ?? [];
    this.overhead = cfg.overheadTokens ?? 0;
  }

  /**
   * Learn from the real size of a prompt. "Four characters a token" is about right for
   * prose and well short for code, and guessing low is what overflows a small window.
   */
  observe(sent: readonly ChatMessage[], promptTokens: number): void {
    const guess = this.estimate(sent) + this.overhead;
    if (guess < 200 || promptTokens <= 0) return; // too small to learn from
    this.scale = Math.min(MAX_SCALE, Math.max(1, promptTokens / guess));
  }

  /** The server refused the last prompt as too long: aim lower. False once that is hopeless. */
  tighten(): boolean {
    if (this.scale >= MAX_SCALE) return false;
    this.scale = Math.min(MAX_SCALE, this.scale * 1.5);
    return true;
  }

  /** Another model took over: use its window. What was learned about the old one no longer holds. */
  retarget(limits: ModelLimits): void {
    const next = budgetFor(limits);
    this.maxTokens = next.maxTokens ?? this.maxTokens;
    this.toolResultCap = next.toolResultCap ?? this.toolResultCap;
    this.scale = 1;
  }

  /** The budget, in the estimator's own units. */
  private get limit(): number {
    return Math.max(1, this.maxTokens / this.scale - this.overhead);
  }

  /** The stable prefix — exposed so callers/tests can assert byte-stability. */
  get systemPrompt(): string {
    return this.system;
  }

  /** Build the message array for one model turn from the run transcript. */
  async assemble(transcript: readonly ChatMessage[]): Promise<ChatMessage[]> {
    const head: ChatMessage[] = [{ role: 'system', content: this.system }, ...this.preamble];
    const edited = transcript.map((m) => this.editOversized(m));

    const limit = this.limit;
    const c = this.compaction;
    const held = c && transcript.length >= c.upTo && transcript[c.upTo - 1] === c.last ? c : null;
    const body = held ? [summaryMessage(held.summary, edited.slice(0, held.upTo)), ...edited.slice(held.upTo)] : edited;
    if (this.estimate([...head, ...body]) <= limit) {
      return mergeUserTurns([...head, ...body]);
    }

    const split = this.splitIndex(edited, head, limit, held?.upTo ?? 0);
    const older = [...(held ? [summaryMessage(held.summary)] : []), ...edited.slice(held?.upTo ?? 0, split)];
    let recent = edited.slice(split);
    if (split === 0) {
      return mergeUserTurns([...head, ...recent]); // nothing left to compact; best effort
    }

    // A summarizer blip must degrade the summary, not fail the run — the
    // deterministic structural summary is always available as the floor.
    let summaryText: string;
    try {
      summaryText = this.summarize ? await this.summarize(older) : structuralSummary(edited.slice(0, split));
    } catch {
      summaryText = structuralSummary(edited.slice(0, split));
    }
    let summaryMsg = summaryMessage(summaryText, edited.slice(0, split));

    // Compaction must actually land under budget: if the kept window alone
    // still exceeds it, shrink the window (never below the final message) —
    // otherwise the oversized prompt ships anyway and the server truncates
    // or 400s.
    while (recent.length > 1 && this.estimate([...head, summaryMsg, ...recent]) > limit) {
      recent = recent.slice(1);
      // Strip to EMPTY if need be, not to one. Guarding this at `> 1` stranded a
      // lone `tool` message: the outer loop then exited on the same bound and
      // shipped a tool result whose calling `assistant` turn had been
      // summarized away. Providers reject that outright, so the "keep at least
      // one message" floor cannot outrank wire-validity — a request that 400s
      // carries less than one that carries only the summary. Found by
      // contextEngine.property.test.ts, which shrank it to four messages.
      while (recent.length > 0 && recent[0].role === 'tool') recent = recent.slice(1);
      summaryMsg = summaryMessage(summaryText, edited.slice(0, edited.length - recent.length));
    }
    const upTo = edited.length - recent.length;
    this.compaction = { upTo, last: transcript[upTo - 1], summary: summaryText };
    return mergeUserTurns([...head, summaryMsg, ...recent]);
  }

  /** Clip any oversized message so no single entry dominates the window. Tool
   *  results use the configured cap; assistant/user prose gets 2× that (it is
   *  rarer, but a rambling model turn must not be kept verbatim forever). */
  private editOversized(message: ChatMessage): ChatMessage {
    const cap = message.role === 'tool' ? this.toolResultCap : this.toolResultCap * 2;
    if (message.content.length <= cap) return message;
    return { ...message, content: `${message.content.slice(0, cap)}\n…[${message.role} output elided: ${message.content.length - cap} more chars${message.role === 'tool' && message.name === 'read_file' ? '; read the rest with line_start and line_end' : ''}]` };
  }

  /**
   * Index at which to cut older|recent. Keeps `keepRecent` messages, more when a large
   * window has room and fewer when they alone would fill it, then moves forward past
   * any leading `tool` messages so the kept window never opens with an orphaned result.
   */
  private splitIndex(messages: ChatMessage[], head: ChatMessage[], limit: number, from: number): number {
    const target = limit * COMPACT_TO;
    const size = (at: number) => this.estimate([...head, ...messages.slice(at)]);
    let split = Math.max(from, messages.length - this.keepRecent);
    if (size(split) > target) {
      const last = Math.max(split, messages.length - Math.min(COMPACT_KEEP, this.keepRecent));
      while (split < last && size(split) > target) split++;
    } else {
      while (split > from && size(split - 1) <= target) split--;
    }
    while (split < messages.length && messages[split].role === 'tool') split++;
    return split;
  }
}

/**
 * Join neighbouring `user` messages. The task brief, memories, a summary and the
 * kickoff can now sit side by side, and some model chat templates reject two
 * `user` turns in a row.
 */
function mergeUserTurns(messages: readonly ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of messages) {
    const prev = out[out.length - 1];
    if (prev?.role === 'user' && m.role === 'user') out[out.length - 1] = { ...prev, content: `${prev.content}\n\n${m.content}` };
    else out.push(m);
  }
  return out;
}

/**
 * A `user` message, not `system`: the summary is derived from tool output, so an
 * injected line could otherwise be promoted to operator authority here.
 */
function summaryMessage(text: string, older: readonly ChatMessage[] = []): ChatMessage {
  // What people told the agent stays in their words: a summary could drop "do not touch the login".
  const told = older.filter((m) => m.role === 'user' && m.content.startsWith(PERSON_MESSAGE)).slice(-KEEP_MESSAGES).map((m) => m.content.slice(0, KEEP_MESSAGE_CHARS));
  return {
    role: 'user',
    content: [`[Earlier progress, compacted to fit the context window]\n${fenceUntrusted('progress summary', text)}`, ...(told.length ? ['[Already read and answered, still in force]', ...told] : [])].join('\n\n'),
  };
}

function structuralSummary(older: ChatMessage[]): string {
  const counts: Record<string, number> = {};
  let toolCalls = 0;
  for (const m of older) {
    counts[m.role] = (counts[m.role] ?? 0) + 1;
    toolCalls += m.toolCalls?.length ?? 0;
  }
  const roleSummary = Object.entries(counts)
    .map(([role, n]) => `${n} ${role}`)
    .join(', ');
  return `${older.length} earlier messages elided (${roleSummary}; ${toolCalls} tool call(s)). Continue from the most recent steps below.`;
}

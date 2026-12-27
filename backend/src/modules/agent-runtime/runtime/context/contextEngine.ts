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
 *      kept verbatim. The summarizer is pluggable (a model-backed one in the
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
import type { ChatMessage } from '../model/types';
import { estimateMessagesTokens } from './tokens';
import { fenceUntrusted } from '../security/untrustedContent';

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
}

const DEFAULTS = { maxTokens: 24_000, keepRecent: 8, toolResultCap: 8_000 } as const;

export class ContextEngine {
  private readonly system: string;
  private readonly maxTokens: number;
  private readonly keepRecent: number;
  private readonly toolResultCap: number;
  private readonly summarize?: (older: ChatMessage[]) => Promise<string>;
  private readonly estimate: (messages: readonly ChatMessage[]) => number;
  private readonly preamble: readonly ChatMessage[];

  constructor(systemPrompt: string, cfg: ContextEngineConfig = {}) {
    this.system = systemPrompt;
    this.maxTokens = cfg.maxTokens ?? DEFAULTS.maxTokens;
    this.keepRecent = cfg.keepRecent ?? DEFAULTS.keepRecent;
    this.toolResultCap = cfg.toolResultCap ?? DEFAULTS.toolResultCap;
    this.summarize = cfg.summarize;
    this.estimate = cfg.estimate ?? estimateMessagesTokens;
    this.preamble = cfg.preamble ?? [];
  }

  /** The stable prefix — exposed so callers/tests can assert byte-stability. */
  get systemPrompt(): string {
    return this.system;
  }

  /** Build the message array for one model turn from the run transcript. */
  async assemble(transcript: readonly ChatMessage[]): Promise<ChatMessage[]> {
    const head: ChatMessage[] = [{ role: 'system', content: this.system }, ...this.preamble];
    const edited = transcript.map((m) => this.editOversized(m));

    if (this.estimate([...head, ...edited]) <= this.maxTokens) {
      return mergeUserTurns([...head, ...edited]);
    }

    const split = this.safeSplitIndex(edited);
    const older = edited.slice(0, split);
    let recent = edited.slice(split);
    if (older.length === 0) {
      return mergeUserTurns([...head, ...recent]); // nothing left to compact; best effort
    }

    // A summarizer blip must degrade the summary, not fail the run — the
    // deterministic structural summary is always available as the floor.
    let summaryText: string;
    try {
      summaryText = this.summarize ? await this.summarize(older) : structuralSummary(older);
    } catch {
      summaryText = structuralSummary(older);
    }
    // A `user` message, not `system`: the summary is derived from tool output, so
    // an injected line could otherwise be promoted to operator authority here.
    const summaryMsg: ChatMessage = {
      role: 'user',
      content: `[Earlier progress, compacted to fit the context window]\n${fenceUntrusted('progress summary', summaryText)}`,
    };

    // Compaction must actually land under budget: if the kept window alone
    // still exceeds it, shrink the window (never below the final message) —
    // otherwise the oversized prompt ships anyway and the server truncates
    // or 400s.
    while (recent.length > 1 && this.estimate([...head, summaryMsg, ...recent]) > this.maxTokens) {
      recent = recent.slice(1);
      // Strip to EMPTY if need be, not to one. Guarding this at `> 1` stranded a
      // lone `tool` message: the outer loop then exited on the same bound and
      // shipped a tool result whose calling `assistant` turn had been
      // summarized away. Providers reject that outright, so the "keep at least
      // one message" floor cannot outrank wire-validity — a request that 400s
      // carries less than one that carries only the summary. Found by
      // contextEngine.property.test.ts, which shrank it to four messages.
      while (recent.length > 0 && recent[0].role === 'tool') recent = recent.slice(1);
    }
    return mergeUserTurns([...head, summaryMsg, ...recent]);
  }

  /** Clip any oversized message so no single entry dominates the window. Tool
   *  results use the configured cap; assistant/user prose gets 2× that (it is
   *  rarer, but a rambling model turn must not be kept verbatim forever). */
  private editOversized(message: ChatMessage): ChatMessage {
    const cap = message.role === 'tool' ? this.toolResultCap : this.toolResultCap * 2;
    if (message.content.length <= cap) return message;
    return { ...message, content: `${message.content.slice(0, cap)}\n…[${message.role} output elided: ${message.content.length - cap} more chars]` };
  }

  /**
   * Index at which to cut older|recent. Starts at `len - keepRecent`, then moves
   * forward past any leading `tool` messages so the kept window never opens with
   * an orphaned tool result.
   */
  private safeSplitIndex(messages: ChatMessage[]): number {
    let split = Math.max(0, messages.length - this.keepRecent);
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

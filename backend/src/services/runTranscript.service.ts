/**
 * Durable run transcript — persists the agent loop's ground-truth conversation
 * (the literal `ChatMessage[]` the model saw) as it runs.
 *
 * Why it exists:
 *   - **Resume foundation** — a run parked awaiting a human (or cut off by a
 *     restart) can only *continue* if its transcript survived. This is the exact
 *     state a future rehydrate-and-continue reads from; without it, the durable
 *     queue can keep a run alive but not resume the loop mid-flight.
 *   - **Audit** — the raw model conversation is the ground truth behind the
 *     human-facing RunStep trace: what the agent actually said, every tool call's
 *     real arguments, every tool result. Distinct from, not redundant with, the
 *     step trace.
 *
 * The loop writes through this store (see the `snapshot` seam in LoopController):
 * once per turn and at every park point, so the persisted transcript is never
 * more than a turn stale. One row per run, upserted.
 */
import { Prisma } from '@prisma/client';
import prisma from '../config/database';
import type { ChatMessage, ModelToolCall } from '../modules/agent-runtime/runtime/model/types';
import { ASK_HUMAN_TOOL, CLARIFICATION_DEFERRAL } from '../modules/agent-runtime/runtime/tools/askHuman';

/**
 * The tool calls a transcript is *parked* on, or null if it isn't parked. A park
 * is an assistant turn whose tool calls have no results yet — i.e. the last
 * message is an `assistant` with `toolCalls`. Both a clarification park (an
 * `ask_human` call) and an approval park (a gated tool call) look like this. Pure
 * — no I/O — so callers that already hold the transcript reuse it without a query.
 */
export function pendingParkCalls(messages: readonly ChatMessage[]): readonly ModelToolCall[] | null {
  if (messages.length === 0) return null;
  const last = messages[messages.length - 1];
  if (last.role !== 'assistant' || !last.toolCalls || last.toolCalls.length === 0) return null;
  return last.toolCalls;
}

/** A point-in-time snapshot of the loop's resumable state. */
export interface TranscriptSnapshot {
  readonly messages: readonly ChatMessage[];
  readonly turns: number;
  readonly revisions: number;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number; readonly totalTokens: number; readonly cachedInputTokens?: number };
}

/** The persisted transcript as read back (messages typed, counters flattened). */
export interface StoredTranscript {
  readonly runId: string;
  readonly messages: ChatMessage[];
  readonly turns: number;
  readonly revisions: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cachedInputTokens: number;
  readonly updatedAt: Date;
}

/**
 * Write through the loop's current state, upserting the run's single transcript
 * row. Idempotent per run: the same runId always updates the same row, so the
 * stored transcript tracks the live loop.
 */
export async function saveTranscript(runId: string, snapshot: TranscriptSnapshot): Promise<void> {
  // Serialize once; `messages` is plain JSON-safe data (roles, strings, tool
  // calls) — cast through Prisma's JSON input type.
  const messages = snapshot.messages as unknown as Prisma.InputJsonValue;
  const counters = {
    turns: snapshot.turns,
    revisions: snapshot.revisions,
    inputTokens: snapshot.usage.inputTokens,
    outputTokens: snapshot.usage.outputTokens,
    totalTokens: snapshot.usage.totalTokens,
    cachedInputTokens: snapshot.usage.cachedInputTokens ?? 0,
  };
  await prisma.runTranscript.upsert({
    where: { runId },
    create: { runId, messages, ...counters },
    update: { messages, ...counters },
  });
}

/**
 * Fold a human's clarification answer into the stored transcript, so a run parked
 * on `ask_human` can be resumed durably: the persisted transcript ends with the
 * assistant turn that made the call (no tool result yet), and this appends the
 * tool results — the answer for the `ask_human` call, a deferral for any sibling
 * calls — exactly as the in-process loop would. After this the transcript is a
 * complete conversation the loop rehydrates and continues from, no special-casing.
 *
 * Returns false (a no-op) if the transcript isn't in a clarification-park state
 * (no stored transcript, or its last message isn't an assistant `ask_human`
 * turn) — the caller should then refuse the durable resume rather than corrupt
 * the run.
 */
export async function appendClarificationAnswer(runId: string, answer: string): Promise<boolean> {
  const stored = await getTranscript(runId);
  if (!stored) return false;
  const calls = pendingParkCalls(stored.messages);
  if (!calls || !calls.some((c) => c.name === ASK_HUMAN_TOOL)) return false;

  const messages: ChatMessage[] = [
    ...stored.messages,
    ...calls.map((call) => ({
      role: 'tool' as const,
      content: call.name === ASK_HUMAN_TOOL ? answer : CLARIFICATION_DEFERRAL,
      toolCallId: call.id,
      name: call.name,
    })),
  ];
  await saveTranscript(runId, {
    messages,
    turns: stored.turns,
    revisions: stored.revisions,
    usage: { inputTokens: stored.inputTokens, outputTokens: stored.outputTokens, totalTokens: stored.totalTokens, cachedInputTokens: stored.cachedInputTokens },
  });
  return true;
}

const INTERRUPTED_CALL =
  'Interrupted: the server stopped while this call was running. It may or may not have taken effect. Check before repeating it.';
const INTERRUPTED_NOTE =
  '[This run was interrupted and has been resumed, possibly on another server. Uncommitted file changes from before may be missing. Check the state of the workspace before you continue.]';

/**
 * Make an interrupted run's transcript safe to continue from. A run cut off while
 * tools were running ends on calls with no results, which model providers reject;
 * and the workspace may not match what the conversation says was done. So give each
 * open call an honest "unknown" result and tell the agent to look before it acts.
 *
 * Returns false when there is no transcript. Safe to repeat.
 */
export async function closeInterruptedTranscript(runId: string): Promise<boolean> {
  const stored = await getTranscript(runId);
  if (!stored || stored.messages.length === 0) return false;
  if (stored.messages[stored.messages.length - 1].content === INTERRUPTED_NOTE) return true;
  const open = pendingParkCalls(stored.messages) ?? [];
  await saveTranscript(runId, {
    messages: [
      ...stored.messages,
      ...open.map((call) => ({ role: 'tool' as const, content: INTERRUPTED_CALL, toolCallId: call.id, name: call.name })),
      { role: 'user', content: INTERRUPTED_NOTE },
    ],
    turns: stored.turns,
    revisions: stored.revisions,
    usage: { inputTokens: stored.inputTokens, outputTokens: stored.outputTokens, totalTokens: stored.totalTokens, cachedInputTokens: stored.cachedInputTokens },
  });
  return true;
}

/** Read a run's stored transcript, or null if the loop never wrote one. */
export async function getTranscript(runId: string): Promise<StoredTranscript | null> {
  const row = await prisma.runTranscript.findUnique({ where: { runId } });
  if (!row) return null;
  return {
    runId: row.runId,
    messages: (row.messages as unknown as ChatMessage[]) ?? [],
    turns: row.turns,
    revisions: row.revisions,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    totalTokens: row.totalTokens,
    cachedInputTokens: row.cachedInputTokens,
    updatedAt: row.updatedAt,
  };
}

/**
 * Append PR-review feedback as a user turn — the reviewer talks directly into
 * the run's conversation, and the rehydrated loop revises. The `marker`
 * (e.g. "[gh-comment:123]") makes webhook redelivery idempotent: if any
 * stored message already carries it, nothing is appended.
 */
export async function appendReviewFeedback(runId: string, feedback: string, marker: string): Promise<boolean> {
  const stored = await getTranscript(runId);
  if (!stored || stored.messages.length === 0) return false;
  if (stored.messages.some((m) => typeof m.content === 'string' && m.content.includes(marker))) return false;

  await saveTranscript(runId, {
    messages: [...stored.messages, { role: 'user', content: `${feedback}\n\n${marker}` }],
    turns: stored.turns,
    revisions: stored.revisions,
    usage: { inputTokens: stored.inputTokens, outputTokens: stored.outputTokens, totalTokens: stored.totalTokens, cachedInputTokens: stored.cachedInputTokens },
  });
  return true;
}

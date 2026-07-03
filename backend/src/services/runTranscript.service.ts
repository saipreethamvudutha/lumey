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
import type { ChatMessage } from '../modules/agent-runtime/runtime/model/types';

/** A point-in-time snapshot of the loop's resumable state. */
export interface TranscriptSnapshot {
  readonly messages: readonly ChatMessage[];
  readonly turns: number;
  readonly revisions: number;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number; readonly totalTokens: number };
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
  };
  await prisma.runTranscript.upsert({
    where: { runId },
    create: { runId, messages, ...counters },
    update: { messages, ...counters },
  });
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
    updatedAt: row.updatedAt,
  };
}

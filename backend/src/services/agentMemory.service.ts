/**
 * Cross-run agent memory — record durable learnings from a run and recall the
 * most relevant ones into a later run's context (RAG), so the agent doesn't
 * relearn the same project every time. Scoped by project. Recall is **semantic**
 * (cosine similarity over local embeddings) when a query vector is supplied, and
 * falls back to **recency** when it isn't — so memory works with or without an
 * embedding model configured.
 */
import type { Prisma } from '@prisma/client';
import prisma from '../config/database';
import { rankBySimilarity, isComparable } from '../lib/vector';
import { logger } from '../lib/logger';

/** How many recent memories to consider as candidates for semantic ranking. */
const SEMANTIC_CANDIDATES = 100;

export interface MemoryInput {
  readonly projectId: string;
  readonly kind: string;
  readonly content: string;
  readonly sourceRunId?: string;
  /** Optional semantic embedding of `content` (from a local embedding model). */
  readonly embedding?: number[];
}

export async function recordMemory(input: MemoryInput) {
  const content = input.content.trim();
  if (!content) return null; // nothing worth remembering
  return prisma.agentMemory.create({
    data: {
      projectId: input.projectId,
      kind: input.kind,
      content,
      sourceRunId: input.sourceRunId ?? null,
      embedding: input.embedding ? (input.embedding as unknown as Prisma.InputJsonValue) : undefined,
    },
  });
}

/**
 * Recall a project's memories: semantically ranked by cosine similarity to
 * `queryEmbedding` when given (RAG), else most-recent-first.
 */
export async function recallMemories(
  projectId: string,
  opts: { limit?: number; queryEmbedding?: number[] } = {},
) {
  const limit = opts.limit ?? 10;
  if (opts.queryEmbedding && opts.queryEmbedding.length) {
    const candidates = await prisma.agentMemory.findMany({
      where: { projectId },
      orderBy: { createdAt: 'desc' },
      take: SEMANTIC_CANDIDATES,
    });
    // COMPARABLE, not merely present. `Array.isArray([])` is true, so an empty
    // embedding — what `embedMany` stores when a provider returns a malformed
    // response — used to count as "embedded" and suppress the recency fallback.
    // A dimension mismatch did the same: after an embedding-model change every
    // prior memory scored 0, the ranking collapsed to input order, and recall
    // was neither semantic nor recent while still being reported as semantic.
    const embedded = candidates
      .filter((m) => Array.isArray(m.embedding) && isComparable(opts.queryEmbedding!, m.embedding as number[]))
      .map((m) => ({ item: m, vector: m.embedding as number[] }));

    if (!embedded.length) {
      // Honest degradation: say so rather than return an arbitrary order that
      // looks semantic. Recency is a real ordering; input order is not.
      logger.debug(
        { projectId, candidates: candidates.length, queryDims: opts.queryEmbedding.length },
        '[memory] no comparable embeddings — falling back to recency',
      );
      return candidates.slice(0, limit);
    }
    return rankBySimilarity(opts.queryEmbedding, embedded, limit);
  }
  return prisma.agentMemory.findMany({
    where: { projectId },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
}

/** The project a task belongs to (for scoping memory), or null. */
export async function projectIdForTask(taskId: string): Promise<string | null> {
  const task = await prisma.task.findUnique({ where: { id: taskId }, select: { projectId: true } });
  return task?.projectId ?? null;
}

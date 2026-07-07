/**
 * Autonomy-grant audit — the append-only trail of who set or changed how much an
 * agent may do on a task without a human. This answers a governance/security
 * question ("who let this agent run unattended, and when?") so it lives as a
 * first-class immutable record, not just a line in the activity feed.
 *
 * Recorded at two points (see task.service): the initial grant at task creation
 * (fromMode null), and every subsequent change through updateTask. Never updated
 * or deleted — the history is the point.
 */
import prisma from '../config/database';
import type { AutonomyMode, Prisma } from '@prisma/client';

/**
 * Append an autonomy-grant record. `fromMode` null marks the initial grant.
 * Accepts an optional transaction client so the grant lands atomically with the
 * task write that caused it. Best-effort by design at the call sites — a failed
 * audit write should never fail the underlying task change, but keeping it inside
 * the same tx (when passed) makes create-time grants all-or-nothing with the task.
 */
export async function recordAutonomyGrant(
  input: { taskId: string; toMode: AutonomyMode; fromMode?: AutonomyMode | null; changedById?: string | null },
  tx?: Prisma.TransactionClient,
) {
  const client = tx ?? prisma;
  return client.autonomyGrant.create({
    data: {
      taskId: input.taskId,
      toMode: input.toMode,
      fromMode: input.fromMode ?? null,
      changedById: input.changedById ?? null,
    },
  });
}

/** A task's autonomy history, newest first, with the actor's name. */
export async function listAutonomyGrants(taskId: string) {
  return prisma.autonomyGrant.findMany({
    where: { taskId },
    orderBy: { createdAt: 'desc' },
    include: { changedBy: { select: { id: true, name: true } } },
  });
}

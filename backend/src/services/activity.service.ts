import { Prisma, UserType } from '@prisma/client';
import prisma from '../config/database';
import { logger } from '../lib/logger';

interface LogActivityParams {
  userId: string;
  projectId?: string;
  action: string;
  targetType?: string;
  targetId?: string;
  details?: Record<string, unknown>;
  /**
   * Who acted — HUMAN or AGENT. Optional: when omitted we derive it from the
   * actor's current type. Pass it from a known agent path to skip the lookup.
   * Stored immutably (the audit fact), independent of any later change to — or
   * deletion of — the user.
   */
  actorType?: UserType;
}

/**
 * Type compatible with both `prisma` and the transaction client passed to
 * `prisma.$transaction(async (tx) => ...)`. Lets callers wrap the activity
 * write in the same transaction as the operation it describes — so we never
 * end up with "task deleted but no audit log" on partial failure. Includes
 * `user` so we can resolve the actor's type for the audit attribution.
 */
type ActivityClient = Pick<typeof prisma, 'activity' | 'user'>;

/**
 * Append an audit-trail entry. Pass a transaction client (`tx`) to write the
 * activity inside the same transaction as the operation it describes. Without
 * tx, the write is fire-and-forget — failures are logged to stderr but never
 * thrown, so activity-log issues can't take down the main request.
 *
 * Examples:
 *   // Fire-and-forget (read-only ops, login events):
 *   await logActivity({ userId, action: 'logged_in' });
 *
 *   // Transactional (mutation + audit must succeed atomically):
 *   await prisma.$transaction(async (tx) => {
 *     await tx.task.delete({ where: { id } });
 *     await logActivity({ userId, action: 'deleted_task', ... }, tx);
 *   });
 */
export async function logActivity(params: LogActivityParams, tx?: ActivityClient): Promise<void> {
  const client = tx ?? prisma;
  // One PK select resolves both immutable audit facts we stamp at write time:
  // the actor's type (human/agent) and their organization (the tenant the
  // audit row belongs to — PR1). Fetched together so tenancy didn't add a
  // second query to the hottest audit path.
  const actor = await client.user.findUnique({
    where: { id: params.userId },
    select: { userType: true, organizationId: true },
  });
  const actorType = params.actorType ?? actor?.userType ?? UserType.HUMAN;
  if (!actor) {
    // No actor row → nothing to attribute the write to and no tenant to stamp.
    // In a transaction, throw so the surrounding mutation rolls back exactly
    // like the FK violation the insert would have hit pre-tenancy. In the
    // fire-and-forget path, warn and skip (that path never throws).
    if (tx) throw new Error(`[activity] actor ${params.userId} not found`);
    logger.warn({ userId: params.userId, action: params.action }, '[activity] actor not found — skipping log');
    return;
  }
  const data = {
    userId: params.userId,
    organizationId: actor.organizationId,
    projectId: params.projectId,
    actorType,
    action: params.action,
    targetType: params.targetType,
    targetId: params.targetId,
    details: params.details ? (params.details as Prisma.InputJsonValue) : undefined,
  };

  if (tx) {
    // Inside a transaction — let errors propagate so the whole tx rolls back.
    await client.activity.create({ data });
    return;
  }

  // Fire-and-forget — log so ops can investigate, but never throw.
  try {
    await client.activity.create({ data });
  } catch (err) {
    logger.error({ err: err }, '[activity] log write failed (continuing anyway):');
  }
}

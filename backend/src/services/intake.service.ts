/**
 * Context-fed intake beyond GitHub — a source-agnostic front door for work.
 *
 * Anything that can make an HTTP POST (a Slack workflow, an email relay like
 * Zapier/Make, a support tool, a CLI) can drop a work item into a project's
 * BACKLOG through one secured endpoint. The item lands labeled with its
 * source ('intake' + e.g. 'slack'), the description records the origin, and
 * the normal triage flow takes over — a human (or the scheduler, once triaged
 * to Ready) decides what runs.
 *
 * Deliberate posture (mirrors the GitHub intake, generalised):
 *   - attribution: external senders have no session, so the task is created by
 *     a senior project member (ADMIN/PM), falling back to an active org
 *     SUPER_ADMIN — the description records the true origin;
 *   - idempotency: an optional `externalRef` becomes a marker label; a replayed
 *     delivery finds it and returns the existing task instead of duplicating;
 *   - safety: items land in BACKLOG (triage), never auto-dispatched — intake
 *     widens the funnel, it does not widen agent autonomy.
 */
import { createHash } from 'node:crypto';
import { UserRole, TaskPriority } from '@prisma/client';
import prisma from '../config/database';
import { logger } from '../lib/logger';
import { NotFoundError, ValidationError } from '../utils/errors';
import { createTask } from './task.service';

export interface IntakeInput {
  /** Target project by id or slug (one required). */
  readonly projectId?: string;
  readonly projectSlug?: string;
  readonly title: string;
  readonly description?: string;
  /** Where this came from, e.g. 'slack', 'email', 'support'. Default 'external'. */
  readonly source?: string;
  readonly priority?: TaskPriority;
  /** Sender identity for the origin note (e.g. an email address / Slack user). */
  readonly submittedBy?: string;
  /** Stable id from the source system — the idempotency key across redeliveries. */
  readonly externalRef?: string;
}

/** Normalise a source into a safe short label segment. */
function sourceLabel(source: string | undefined): string {
  const s = (source ?? 'external').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24);
  return s || 'external';
}

function refMarker(source: string, externalRef: string): string {
  // Hash the discriminating part so two distinct externalRefs never collide
  // after truncation (a raw slice(0,50) can drop the differing tail of long
  // URLs / timestamped ids and match the WRONG existing task → silent loss).
  const digest = createHash('sha256').update(externalRef).digest('hex').slice(0, 32);
  return `intake:${source}:${digest}`;
}

export async function ingestIntakeItem(
  input: IntakeInput,
): Promise<{ taskId: string; duplicate: boolean }> {
  if (!input.projectId && !input.projectSlug) {
    throw new ValidationError('projectId or projectSlug is required');
  }
  const project = await prisma.project.findFirst({
    where: input.projectId ? { id: input.projectId } : { slug: input.projectSlug },
    select: { id: true, organizationId: true },
  });
  if (!project) throw new NotFoundError('Project');

  const source = sourceLabel(input.source);

  // Idempotency: a redelivered item finds its marker and stops.
  if (input.externalRef) {
    const marker = refMarker(source, input.externalRef);
    const existing = await prisma.task.findFirst({
      where: { projectId: project.id, labels: { has: marker } },
      select: { id: true },
    });
    if (existing) return { taskId: existing.id, duplicate: true };
  }

  // Attribution: same resolution as the GitHub intake — a senior project
  // member, falling back to an active org SUPER_ADMIN.
  const member = await prisma.projectMember.findFirst({
    where: { projectId: project.id, role: { in: [UserRole.ADMIN, UserRole.PRODUCT_MANAGER] } },
    orderBy: { joinedAt: 'asc' },
    select: { userId: true },
  });
  const creatorId =
    member?.userId ??
    (
      await prisma.user.findFirst({
        where: { organizationId: project.organizationId, role: UserRole.SUPER_ADMIN, isActive: true },
        select: { id: true },
      })
    )?.id;
  if (!creatorId) throw new ValidationError('No project admin available to attribute the intake item to');

  const description = [
    input.description?.trim() || '_No description provided._',
    '',
    '---',
    `Submitted via ${source} intake${input.submittedBy ? ` by ${input.submittedBy}` : ''}.`,
  ].join('\n');

  const labels = ['intake', source];
  if (input.externalRef) labels.push(refMarker(source, input.externalRef));

  const task = await createTask(
    project.id,
    {
      title: input.title.trim(),
      description,
      status: 'BACKLOG', // triage first — intake never auto-dispatches
      ...(input.priority ? { priority: input.priority } : {}),
      labels,
    },
    creatorId,
    UserRole.ADMIN, // internal create path; creator resolved above
  );

  logger.info({ projectId: project.id, taskId: task.id, source }, '[intake] item ingested as task');
  return { taskId: task.id, duplicate: false };
}

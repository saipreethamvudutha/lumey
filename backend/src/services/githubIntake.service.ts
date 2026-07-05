/**
 * GitHub work intake — the "start work from where developers live" seam.
 *
 * An issue labeled `agent` on a repo wired to a project becomes a Lumey task
 * on that project's board, in Ready, carrying the issue's title/body/labels
 * and a link back. The label IS the opt-in: nobody's backlog gets imported
 * wholesale, a human deliberately hands each issue to the fleet.
 *
 * Optional auto-assignment: `ProjectGitHubIntegration.intakeAssignAgentId`
 * assigns the created task to that agent user — the agent scheduler's sweep
 * (or a human click) dispatches it from there.
 *
 * Idempotent by construction: every imported task carries a
 * `gh-issue:<number>` label; redeliveries and label-flapping find it and do
 * nothing. Events arrive through the existing HMAC-verified webhook.
 */
import { UserRole } from '@prisma/client';
import prisma from '../config/database';
import { logger } from '../lib/logger';
import { createTask } from './task.service';

/** The GitHub label that opts an issue into the fleet. */
export const INTAKE_LABEL = 'agent';

/** Marker label linking a task back to its source issue (idempotency key). */
export function issueMarker(issueNumber: number): string {
  return `gh-issue:${issueNumber}`;
}

export interface GitHubIssueEvent {
  action: string; // 'labeled' | 'opened' | …
  label?: { name?: string } | null;
  issue?: {
    number: number;
    title?: string;
    body?: string | null;
    html_url?: string;
    labels?: Array<{ name?: string }>;
  } | null;
}

/** Does this event represent "an issue was handed to the agents"? */
function isIntakeSignal(payload: GitHubIssueEvent): boolean {
  const labels = (payload.issue?.labels ?? []).map((l) => l.name).filter(Boolean) as string[];
  if (payload.action === 'labeled') return payload.label?.name === INTAKE_LABEL;
  if (payload.action === 'opened' || payload.action === 'reopened') return labels.includes(INTAKE_LABEL);
  return false;
}

/** Rough type inference from the issue's own labels. */
function inferTaskType(labels: string[]): 'BUG' | 'CHORE' | 'FEATURE' {
  const lower = labels.map((l) => l.toLowerCase());
  if (lower.some((l) => l.includes('bug'))) return 'BUG';
  if (lower.some((l) => l.includes('chore') || l.includes('maintenance'))) return 'CHORE';
  return 'FEATURE';
}

/**
 * Import an `issues` webhook event. Returns what happened — the handler
 * echoes it so GitHub's delivery log doubles as a debugging trail.
 */
export async function processIssueEvent(
  projectId: string,
  payload: GitHubIssueEvent,
): Promise<{ taskId?: string; assigned?: boolean; ignored?: string }> {
  const issue = payload.issue;
  if (!issue?.number) return { ignored: 'no issue in payload' };
  if (!isIntakeSignal(payload)) return { ignored: `action=${payload.action} without ${INTAKE_LABEL} label` };

  // Idempotency: redelivery / label flapping finds the marker and stops.
  const marker = issueMarker(issue.number);
  const existing = await prisma.task.findFirst({
    where: { projectId, labels: { has: marker } },
    select: { id: true },
  });
  if (existing) return { taskId: existing.id, ignored: 'already imported' };

  // Attribution: webhook events have no session, so the task is created by a
  // senior project member (ADMIN/PM), falling back to any active org
  // SUPER_ADMIN. The task body records the true origin.
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true, organizationId: true },
  });
  if (!project) return { ignored: 'project gone' };
  const member = await prisma.projectMember.findFirst({
    where: { projectId, role: { in: [UserRole.ADMIN, UserRole.PRODUCT_MANAGER] } },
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
  if (!creatorId) return { ignored: 'no creator available' };

  const issueLabels = (issue.labels ?? []).map((l) => l.name).filter(Boolean) as string[];
  const description = [
    issue.body?.trim() || '_No description on the issue._',
    '',
    `---`,
    `Imported from GitHub issue [#${issue.number}](${issue.html_url ?? ''}) via the \`${INTAKE_LABEL}\` label.`,
  ].join('\n');

  // Optional auto-assignment to the integration's configured intake agent —
  // the agent scheduler's sweep (or a human) dispatches from Ready.
  const integration = await prisma.projectGitHubIntegration.findUnique({
    where: { projectId },
    select: { intakeAssignAgentId: true },
  });
  const assignAgentId = integration?.intakeAssignAgentId ?? undefined;

  const task = await createTask(
    projectId,
    {
      title: issue.title || `GitHub issue #${issue.number}`,
      description,
      taskType: inferTaskType(issueLabels),
      status: 'TODO', // "Ready" on the board — groomed work an agent may pick up
      labels: [...issueLabels.filter((l) => l !== INTAKE_LABEL), INTAKE_LABEL, marker],
      ...(assignAgentId ? { assigneeId: assignAgentId } : {}),
    },
    creatorId,
    UserRole.ADMIN, // internal create path; creator resolved above
  );

  logger.info({ projectId, issue: issue.number, taskId: task.id }, '[github-intake] issue imported as task');
  return { taskId: task.id, assigned: Boolean(assignAgentId) };
}

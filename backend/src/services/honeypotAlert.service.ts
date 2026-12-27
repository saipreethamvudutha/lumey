/**
 * What happens when a run trips a honeypot: put it on record, tell people, and
 * keep the task from being picked up again.
 *
 * Every step is independent and best-effort. A database blip must not stop the
 * alert from being logged, and nothing here may throw into the agent's tool call.
 */
import prisma from '../config/database';
import { logger, securityLogger } from '../lib/logger';
import { recordHoneypotFinding } from '../observability/metrics';
import type { HoneypotFinding, HoneypotRule } from '../modules/agent-runtime/runtime/security/honeypot';
import { appendStep } from './agentRun.service';
import { createBulkNotifications } from './notification.service';

export interface HoneypotAlertContext {
  readonly runId: string;
  readonly taskId: string;
  readonly agentId: string;
}

/** Findings honest work also causes. On record, but not worth a ping. */
const QUIET_RULES: ReadonlySet<HoneypotRule> = new Set(['decoy-swept', 'decoy-changed', 'git-programs-changed']);

export async function raiseHoneypotAlert(ctx: HoneypotAlertContext, finding: HoneypotFinding): Promise<void> {
  const attempt = async (what: string, fn: () => Promise<unknown>): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      logger.error({ err, runId: ctx.runId, what }, '[honeypot] alert step failed');
    }
  };

  const fields = { event: 'honeypot_tripped', ...ctx, ...finding };
  if (finding.severity === 'critical') securityLogger.error(fields, 'agent tripped a honeypot');
  else securityLogger.warn(fields, 'suspicious agent activity');
  recordHoneypotFinding(finding.rule, finding.severity);

  // Block first: the scheduler re-dispatches any actionable, unblocked task whose
  // run has ended, which would send the same agent straight back in.
  if (finding.stops) {
    await attempt('block task', () =>
      prisma.task.update({
        where: { id: ctx.taskId },
        data: { isBlocked: true, blockerNote: `Agent run stopped by a security honeypot: ${finding.summary} Review the run before unblocking.` },
      }),
    );
  }
  await attempt('record step', () =>
    appendStep(ctx.runId, {
      type: 'COMMAND',
      title: finding.stops ? 'Security: run stopped by honeypot' : 'Security: suspicious activity',
      detail: `${finding.summary} [${finding.rule}, ${finding.severity}]`,
    }),
  );
  if (finding.severity === 'critical' || !QUIET_RULES.has(finding.rule)) {
    await attempt('notify', () => notifyHoneypot(ctx, finding));
  }
}

/** Tell the project's managers and its organization's admins. */
async function notifyHoneypot(ctx: HoneypotAlertContext, finding: HoneypotFinding): Promise<void> {
  const task = await prisma.task.findUnique({
    where: { id: ctx.taskId },
    select: { title: true, projectId: true, project: { select: { organizationId: true } } },
  });
  if (!task) return;
  const [managers, admins] = await Promise.all([
    prisma.projectMember.findMany({
      where: { projectId: task.projectId, role: { in: ['ADMIN', 'PRODUCT_MANAGER'] }, user: { isActive: true } },
      select: { userId: true },
    }),
    prisma.user.findMany({
      where: { organizationId: task.project.organizationId, role: { in: ['SUPER_ADMIN', 'ADMIN'] }, isActive: true, userType: 'HUMAN' },
      select: { id: true },
    }),
  ]);
  const recipients = new Set([...managers.map((m) => m.userId), ...admins.map((a) => a.id)]);
  const rows = [...recipients].map((userId) => ({
    userId,
    type: 'agent_honeypot',
    title: finding.stops ? 'Agent stopped by a honeypot' : 'Suspicious agent activity',
    body: `"${task.title}": ${finding.summary}`,
    link: `/projects/${task.projectId}/tasks/${ctx.taskId}`,
  }));
  if (!rows.length) return;
  // A critical finding is a security event, so it ignores mute settings (see the
  // note on createNotification). Warnings respect them.
  if (finding.severity === 'critical') await prisma.notification.createMany({ data: rows });
  else await createBulkNotifications(rows);
}

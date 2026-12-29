/**
 * Reaches people outside Lumey, by email or Slack, when an agent waits and they are not looking.
 *
 * It follows the notifications a person already gets. What stays unread for a few minutes, and
 * is of a kind they asked for, goes out once per channel. By default a message only says that
 * something waits and links to it; opening it needs the normal sign-in.
 */
import { AlertChannelKind, AlertDeliveryStatus, ApprovalStatus, MissionStatus, RunStatus, UserType, type AlertChannel, type Notification, type Prisma } from '@prisma/client';
import prisma from '../config/database';
import { env } from '../config/env';
import { NOTIFICATION_TYPES } from '../constants/notificationTypes';
import { logger } from '../lib/logger';
import { openSecret, sealSecret } from '../lib/secretBox';
import { isPrivate } from '../lib/privacy';
import { isAddress, sendMail, SmtpError, type SmtpServer } from '../lib/smtp';
import { NotFoundError, ValidationError } from '../utils/errors';
import { logActivity } from './activity.service';
import { plainText, slack, SlackError } from './slack';

const MAX_TRIES = 5;
/** Minutes to wait after each failed try. */
const BACKOFF = [1, 5, 15, 60];
/** More than this in an hour is noise. The rest stays in Lumey. */
const MAX_PER_HOUR = 20;
const TOO_OLD_MS = 12 * 3_600_000;
/** A Slack section holds 3,000 characters. Nobody should allow what they cannot read in full. */
const MAX_DETAIL = 2_800;

export const DEFAULT_TYPES = ['agent_needs_you', 'agent_run_failed', 'agent_honeypot', 'gateway_limit'];

/** Where people open Lumey. */
export function webUrl(): string {
  const base = env.LUMEY_PUBLIC_URL ?? (env.LUMEY_WEB_DIR ? env.BACKEND_PUBLIC_URL ?? `http://localhost:${env.PORT}` : env.CORS_ORIGIN.split(',')[0].trim());
  return base.replace(/\/+$/, '');
}
const linkTo = (path: string | null) => `${webUrl()}${path?.startsWith('/') && !path.startsWith('//') ? path : '/'}`;

// ─── What the organization set up ───

interface MailConfig {
  host: string;
  port: number;
  security: SmtpServer['security'];
  user: string | null;
  from: string;
}

export interface ChannelInput {
  enabled?: boolean;
  includeDetails?: boolean;
  /** Left out = keep the saved one. */
  secret?: string;
  /** SLACK: lets people press buttons in Slack. null removes it. */
  appToken?: string | null;
  mail?: MailConfig;
}

const view = (c: AlertChannel) => ({
  kind: c.kind, enabled: c.enabled, includeDetails: c.includeDetails, mail: c.kind === 'EMAIL' ? (c.config as unknown as MailConfig) : null,
  hasSecret: c.secretSealed !== null, hasAppToken: c.appTokenSealed !== null, lastError: c.lastError, updatedAt: c.updatedAt,
});

export async function listChannels(organizationId: string) {
  return (await prisma.alertChannel.findMany({ where: { organizationId }, orderBy: { kind: 'asc' } })).map(view);
}

export async function saveChannel(viewer: { id: string; organizationId: string }, kind: AlertChannelKind, input: ChannelInput) {
  const { organizationId } = viewer;
  const now = await prisma.alertChannel.findUnique({ where: { organizationId_kind: { organizationId, kind } } });
  if (kind === 'EMAIL') {
    if (!input.mail && !now) throw new ValidationError('Say which mail server to use.');
    if (input.mail && !isAddress(input.mail.from)) throw new ValidationError('The sender must be one plain email address.');
    const before = now?.config as unknown as MailConfig | undefined;
    // A saved password goes only to the server it was entered for.
    if (now?.secretSealed && input.mail?.user && !input.secret && (before?.host !== input.mail.host || before?.port !== input.mail.port || before?.security !== input.mail.security)) throw new ValidationError('The mail server changed. Enter the password again.');
    if (input.mail?.user && input.mail.security === 'none' && !['localhost', '127.0.0.1', '::1'].includes(input.mail.host)) throw new ValidationError('A password is never sent without encryption. Choose TLS or STARTTLS.');
  } else {
    if (!input.secret && !now?.secretSealed) throw new ValidationError('Enter the bot token of your Slack app.');
    if (input.secret && !input.secret.startsWith('xoxb-')) throw new ValidationError('A Slack bot token starts with xoxb-.');
    if (input.appToken && !input.appToken.startsWith('xapp-')) throw new ValidationError('A Slack app-level token starts with xapp-.');
    if (input.secret) await slack(input.secret, 'auth.test').catch((err: Error) => { throw new ValidationError(err.message); });
  }
  const noPassword = kind === 'EMAIL' && input.mail && !input.mail.user;
  const data = {
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}), ...(input.includeDetails !== undefined ? { includeDetails: input.includeDetails } : {}),
    ...(input.mail ? { config: input.mail as unknown as Prisma.InputJsonValue } : {}),
    ...(noPassword ? { secretSealed: null } : input.secret ? { secretSealed: sealSecret(input.secret) } : {}),
    ...(input.appToken !== undefined ? { appTokenSealed: input.appToken ? sealSecret(input.appToken) : null } : {}),
    lastError: null,
  };
  const saved = await prisma.alertChannel.upsert({ where: { organizationId_kind: { organizationId, kind } }, create: { organizationId, kind, ...data }, update: data });
  await logActivity({ userId: viewer.id, action: 'saved_alert_channel', targetType: 'organization', targetId: organizationId, details: { kind, enabled: saved.enabled, includeDetails: saved.includeDetails, buttons: saved.appTokenSealed !== null } });
  return view(saved);
}

export async function removeChannel(viewer: { id: string; organizationId: string }, kind: AlertChannelKind): Promise<void> {
  const { count } = await prisma.alertChannel.deleteMany({ where: { organizationId: viewer.organizationId, kind } });
  if (!count) throw new NotFoundError('Channel');
  await logActivity({ userId: viewer.id, action: 'removed_alert_channel', targetType: 'organization', targetId: viewer.organizationId, details: { kind } });
}

// ─── What each person chose ───

const TYPES = new Set(NOTIFICATION_TYPES.map((t) => t.type));

export async function myAlerts(viewer: { id: string; organizationId: string }) {
  const [p, channels] = await Promise.all([
    prisma.alertPreference.findUnique({ where: { userId: viewer.id } }),
    prisma.alertChannel.findMany({ where: { organizationId: viewer.organizationId, enabled: true }, select: { kind: true, includeDetails: true, appTokenSealed: true } }),
  ]);
  return {
    email: p?.email ?? false, slack: p?.slack ?? false, types: p?.types ?? DEFAULT_TYPES, afterMinutes: p?.afterMinutes ?? 2,
    available: channels.map((c) => c.kind), slackButtons: channels.some((c) => c.kind === 'SLACK' && c.includeDetails && c.appTokenSealed),
  };
}

export async function saveMyAlerts(viewer: { id: string; organizationId: string; email: string }, input: { email: boolean; slack: boolean; types: string[]; afterMinutes: number }) {
  const unknown = input.types.filter((t) => !TYPES.has(t));
  if (unknown.length) throw new ValidationError(`Unknown kind of notice: ${unknown.join(', ')}.`);
  const kinds = [...(input.email ? [AlertChannelKind.EMAIL] : []), ...(input.slack ? [AlertChannelKind.SLACK] : [])];
  const channels = await prisma.alertChannel.findMany({ where: { organizationId: viewer.organizationId, kind: { in: kinds }, enabled: true } });
  for (const k of kinds) if (!channels.some((c) => c.kind === k)) throw new ValidationError(`${k === 'EMAIL' ? 'Email' : 'Slack'} is not set up. Ask a super admin.`);
  let slackUserId: string | null = null;
  if (input.slack) {
    // Found by the address of the account, so nobody can send their alerts to someone else.
    const found = await slack<{ user: { id: string } }>(openSecret(channels.find((c) => c.kind === 'SLACK')!.secretSealed!), 'users.lookupByEmail', { email: viewer.email }).catch((err: Error) => { throw new ValidationError(err.message); });
    slackUserId = found.user.id;
  }
  const data = { email: input.email, slack: input.slack, types: [...new Set(input.types)], afterMinutes: input.afterMinutes, slackUserId };
  await prisma.alertPreference.upsert({ where: { userId: viewer.id }, create: { userId: viewer.id, ...data }, update: data });
  return myAlerts(viewer);
}

// ─── What is said ───

const LABEL = new Map(NOTIFICATION_TYPES.map((t) => [t.type, t.label]));
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

interface Words {
  title: string;
  body: string;
  link: string;
}

export function wordsFor(n: Pick<Notification, 'type' | 'title' | 'body' | 'link'>, details: boolean): Words {
  if (details) return { title: n.title, body: n.body ?? '', link: linkTo(n.link) };
  // Nothing about the work leaves Lumey, only what kind of notice it is.
  if (n.type === 'test') return { title: n.title, body: n.body ?? '', link: linkTo(n.link) };
  return { title: `Lumey: ${LABEL.get(n.type) ?? 'Something waits for you'}`, body: 'Open Lumey to see what it is about.', link: linkTo(n.link) };
}

/** Notices about work. When their task cannot be found, nobody can say whether it is private. */
const ABOUT_WORK = new Set(['agent_needs_you', 'agent_run_failed', 'agent_work_ready', 'agent_replied', 'agent_honeypot', 'skill_suggested', 'blocker_alert']);

/** May the words of this notice leave Lumey? Never those about private work, whatever the channel is set to. */
async function mayTell(n: Pick<Notification, 'type' | 'link' | 'runId'>): Promise<boolean> {
  const id = (pattern: RegExp) => pattern.exec(n.link ?? '')?.[1];
  const [mission, task] = [id(/^\/missions\/([0-9a-f-]{36})/), id(/\/tasks\/([0-9a-f-]{36})/)];
  const labels = { task: { select: { labels: true } } } as const;
  const about = n.runId ? (await prisma.agentRun.findUnique({ where: { id: n.runId }, select: labels }))?.task
    : mission ? (await prisma.mission.findUnique({ where: { id: mission }, select: labels }))?.task
      : task ? await prisma.task.findUnique({ where: { id: task }, select: { labels: true } }) : null;
  return about ? !isPrivate(about.labels) : !ABOUT_WORK.has(n.type);
}

export const mailFor = (w: Words) => ({
  subject: w.title.slice(0, 200),
  text: `${w.title}\n\n${w.body}\n\n${w.link}\n\nYou get this because you turned on email alerts in Lumey. Change that under Account.`,
  html: `<div style="font-family:system-ui,sans-serif;font-size:15px;line-height:1.5;color:#1b2130;max-width:560px"><p style="font-size:17px;font-weight:600">${escapeHtml(w.title)}</p><p style="white-space:pre-wrap">${escapeHtml(w.body)}</p><p><a href="${escapeHtml(w.link)}" style="display:inline-block;background:#1f5eff;color:#ffffff;padding:9px 16px;border-radius:8px;text-decoration:none">Open in Lumey</a></p><p style="font-size:12px;color:#5b6578">You get this because you turned on email alerts in Lumey. Change that under Account.</p></div>`,
});

/** The approval a notice is about, when it can be decided from its words alone. */
async function answerable(runId: string | null) {
  if (!runId) return null;
  const open = await prisma.runApprovalRequest.findMany({ where: { runId, status: ApprovalStatus.PENDING, run: { status: RunStatus.AWAITING_INPUT } }, select: { id: true, summary: true, detail: true } });
  const one = open.length === 1 ? open[0] : null;
  return one && one.summary.length <= 1_000 && (one.detail?.length ?? 0) <= MAX_DETAIL ? one : null;
}

async function slackMessage(n: Notification, channel: Pick<AlertChannel, 'appTokenSealed'>, details: boolean) {
  const w = wordsFor(n, details);
  const approval = details && channel.appTokenSealed ? await answerable(n.runId) : null;
  const button = (action_id: string, text: string, more: object) => ({ type: 'button', action_id, text: plainText(text, 70), ...more });
  return {
    text: w.title.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!), unfurl_links: false,
    blocks: [
      { type: 'section', text: plainText(w.title, 2_900) },
      ...(approval
        ? [{ type: 'section', text: plainText(approval.summary, 2_900) }, ...(approval.detail ? [{ type: 'rich_text', elements: [{ type: 'rich_text_preformatted', elements: [{ type: 'text', text: approval.detail }] }] }] : [])]
        : w.body ? [{ type: 'section', text: plainText(w.body, 2_900) }] : []),
      { type: 'actions', elements: [
        ...(approval ? [button('lumey_allow', 'Allow once', { style: 'primary', value: approval.id }), button('lumey_refuse', 'Refuse', { style: 'danger', value: approval.id })] : []),
        button('lumey_open', 'Open in Lumey', { url: w.link }),
      ] },
    ],
  };
}

async function deliver(channel: AlertChannel, to: { email: string; slackUserId: string | null }, n: Notification): Promise<void> {
  const details = channel.includeDetails && (await mayTell(n));
  if (channel.kind === 'EMAIL') {
    const c = channel.config as unknown as MailConfig;
    await sendMail({ ...c, password: channel.secretSealed ? openSecret(channel.secretSealed) : null }, { to: to.email, ...mailFor(wordsFor(n, details)) });
    return;
  }
  await slack(openSecret(channel.secretSealed!), 'chat.postMessage', { channel: to.slackUserId, ...(await slackMessage(n, channel, details)) });
}

/** Sends one message to the person who asks, and to nobody else. */
export async function testChannel(viewer: { id: string; organizationId: string; email: string }, kind: AlertChannelKind): Promise<{ sentTo: string }> {
  const channel = await prisma.alertChannel.findUnique({ where: { organizationId_kind: { organizationId: viewer.organizationId, kind } } });
  if (!channel) throw new NotFoundError('Channel');
  try {
    const slackUserId = kind === 'SLACK' ? (await slack<{ user: { id: string } }>(openSecret(channel.secretSealed!), 'users.lookupByEmail', { email: viewer.email })).user.id : null;
    await deliver(channel, { email: viewer.email, slackUserId }, { id: 'test', userId: viewer.id, type: 'test', title: 'Lumey can reach you here', body: 'This is a test you asked for.', link: '/account', runId: null, read: false, createdAt: new Date() });
    await prisma.alertChannel.update({ where: { id: channel.id }, data: { lastError: null } });
    return { sentTo: viewer.email };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await prisma.alertChannel.update({ where: { id: channel.id }, data: { lastError: message.slice(0, 500) } });
    throw new ValidationError(`The test was not sent: ${message}`);
  }
}

// ─── Sending ───

/** Put what people have not seen in time into the queue. One statement, so two servers queue it once. */
async function queue(now: Date): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO "alert_deliveries" ("id", "notificationId", "channel", "sendAfter", "createdAt")
    SELECT gen_random_uuid()::text, n."id", c."kind", ${now}, ${now}
    FROM "notifications" n
    JOIN "alert_preferences" p ON p."userId" = n."userId"
    JOIN "users" u ON u."id" = n."userId" AND u."isActive"
    JOIN "alert_channels" c ON c."organizationId" = u."organizationId" AND c."enabled"
    WHERE n."read" = false AND n."type" = ANY(p."types")
      AND ((c."kind" = 'EMAIL' AND p."email") OR (c."kind" = 'SLACK' AND p."slack" AND p."slackUserId" IS NOT NULL))
      AND n."createdAt" > GREATEST(p."updatedAt", c."createdAt", ${new Date(now.getTime() - TOO_OLD_MS)})
      AND n."createdAt" <= ${now}::timestamp - p."afterMinutes" * INTERVAL '1 minute'
    ON CONFLICT ("notificationId", "channel") DO NOTHING`;
}

/** Why there is no point in sending this any more, or null. */
async function pointless(n: Notification): Promise<string | null> {
  if (n.read) return 'Seen in Lumey meanwhile.';
  if (n.type !== 'agent_needs_you') return null;
  if (n.runId) {
    const run = await prisma.agentRun.findUnique({ where: { id: n.runId }, select: { status: true } });
    return run?.status === RunStatus.AWAITING_INPUT ? null : 'Answered meanwhile.';
  }
  const mission = /^\/missions\/([0-9a-f-]{36})$/.exec(n.link ?? '')?.[1];
  const m = mission ? await prisma.mission.findUnique({ where: { id: mission }, select: { status: true } }) : null;
  return m && m.status !== MissionStatus.BLOCKED && m.status !== MissionStatus.PLAN_READY ? 'Answered meanwhile.' : null;
}

/** One round: queue what is due, then send it. Returns how many were sent. */
export async function sendAlerts(now = new Date()): Promise<number> {
  await queue(now);
  const due = await prisma.alertDelivery.findMany({ where: { status: AlertDeliveryStatus.PENDING, sendAfter: { lte: now } }, orderBy: { sendAfter: 'asc' }, take: 50 });
  let sent = 0;
  for (const d of due) {
    // Taking it also sets when it is tried again, should this server stop in the middle.
    const again = new Date(now.getTime() + BACKOFF[Math.min(d.attempts, BACKOFF.length - 1)] * 60_000);
    const { count } = await prisma.alertDelivery.updateMany({ where: { id: d.id, status: AlertDeliveryStatus.PENDING, attempts: d.attempts }, data: { attempts: { increment: 1 }, sendAfter: again } });
    if (!count) continue;
    const end = (status: AlertDeliveryStatus, note: string | null) => prisma.alertDelivery.update({ where: { id: d.id }, data: { status, note, ...(status === AlertDeliveryStatus.SENT ? { sentAt: new Date() } : {}) } });
    const n = await prisma.notification.findUnique({ where: { id: d.notificationId }, include: { user: { select: { email: true, isActive: true, userType: true, organizationId: true, alertPreference: true } } } });
    if (!n) continue;
    const { user, ...notice } = n;
    const p = user.alertPreference;
    const channel = await prisma.alertChannel.findUnique({ where: { organizationId_kind: { organizationId: user.organizationId, kind: d.channel } } });
    const off = !user.isActive || user.userType !== UserType.HUMAN || !channel?.enabled || !(d.channel === 'EMAIL' ? p?.email : p?.slack && p.slackUserId);
    const why = off ? 'Turned off meanwhile.' : await pointless(notice);
    if (why) { await end(AlertDeliveryStatus.SKIPPED, why); continue; }
    const lately = await prisma.alertDelivery.count({ where: { channel: d.channel, status: AlertDeliveryStatus.SENT, sentAt: { gte: new Date(now.getTime() - 3_600_000) }, notification: { userId: n.userId } } });
    if (lately >= MAX_PER_HOUR) { await end(AlertDeliveryStatus.SKIPPED, `More than ${MAX_PER_HOUR} alerts within an hour.`); continue; }
    try {
      await deliver(channel!, { email: user.email, slackUserId: p!.slackUserId }, notice);
      await end(AlertDeliveryStatus.SENT, null);
      if (channel!.lastError) await prisma.alertChannel.update({ where: { id: channel!.id }, data: { lastError: null } });
      sent++;
    } catch (err) {
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      const final = d.attempts + 1 >= MAX_TRIES || ((err instanceof SlackError || err instanceof SmtpError) && err.permanent);
      logger.warn({ deliveryId: d.id, channel: d.channel, message, final }, '[alerts] could not send');
      await prisma.alertDelivery.update({ where: { id: d.id }, data: { note: message, ...(final ? { status: AlertDeliveryStatus.FAILED } : {}) } });
      await prisma.alertChannel.update({ where: { id: channel!.id }, data: { lastError: message } });
    }
  }
  return sent;
}

let timer: NodeJS.Timeout | undefined;
export const alertSweep = {
  start(everyMs = 15_000): void {
    let busy = false;
    timer ??= setInterval(() => {
      if (busy) return;
      busy = true;
      sendAlerts().catch((err) => logger.warn({ err }, '[alerts] sweep failed (non-fatal)')).finally(() => { busy = false; });
    }, everyMs);
    timer.unref();
  },
  stop(): void {
    clearInterval(timer);
    timer = undefined;
  },
};

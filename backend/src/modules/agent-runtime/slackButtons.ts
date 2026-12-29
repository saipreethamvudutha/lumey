/**
 * Allow or refuse from Slack.
 *
 * Lumey opens the connection to Slack (Socket Mode), so nothing has to be reachable from the
 * internet. A press counts only for the Lumey account whose Slack id it is, and only with the
 * rights that account has in Lumey at that moment: the same checks as the button in the app.
 */
import { UserType } from '@prisma/client';
import prisma from '../../config/database';
import { logger, securityLogger } from '../../lib/logger';
import { openSecret } from '../../lib/secretBox';
import { checkPermissionForUser } from '../../services/rbac.service';
import { slack } from '../../services/slack';
import { AppError } from '../../utils/errors';
import { assertProjectAccess } from '../team/missionAccess';
import { decideApproval } from './runOrchestrator';

interface Press {
  type?: string;
  user?: { id?: string };
  container?: { channel_id?: string; message_ts?: string };
  actions?: { action_id?: string; value?: string }[];
}

/** What a press did, in words for the person who pressed. */
export async function pressed(organizationId: string, press: Press): Promise<string | null> {
  const action = press.actions?.[0];
  if (press.type !== 'block_actions' || !action?.value || !press.user?.id || (action.action_id !== 'lumey_allow' && action.action_id !== 'lumey_refuse')) return null;
  // Two accounts with one Slack id: nobody can say whose press it is.
  const [pref, second] = await prisma.alertPreference.findMany({ where: { slackUserId: press.user.id, slack: true, user: { organizationId, isActive: true, userType: UserType.HUMAN } }, include: { user: true }, take: 2 });
  const refused = (why: string) => {
    securityLogger.warn({ event: 'slack_decision_refused', organizationId, slackUserId: press.user!.id, approvalId: action.value, why }, 'a press in Slack was refused');
    return 'Not done: you may not decide this. Open Lumey to see why.';
  };
  if (!pref || second) return refused(second ? 'more than one account' : 'no account');
  const approval = await prisma.runApprovalRequest.findFirst({ where: { id: action.value, run: { organizationId } }, select: { id: true, run: { select: { task: { select: { projectId: true } } } } } });
  if (!approval) return refused('no such approval');
  if (!(await checkPermissionForUser(pref.user, 'run.control'))) return refused('no permission');
  try {
    await assertProjectAccess(pref.user, approval.run.task.projectId);
  } catch {
    return refused('no project access');
  }
  const approved = action.action_id === 'lumey_allow';
  try {
    await decideApproval({ approvalId: approval.id, approved, userId: pref.userId });
    return approved ? `Allowed by ${pref.user.name}.` : `Refused by ${pref.user.name}.`;
  } catch (err) {
    if (err instanceof AppError) return `Not done: ${err.message}`;
    logger.error({ err, approvalId: approval.id }, '[slack] could not pass on a decision');
    return 'Not done: something went wrong. Open Lumey and decide there.';
  }
}

/** A line can die without a word (sleep, a changed network). A fresh one this often limits how long that lasts. */
const RENEW_MS = 10 * 60_000;

/** One open connection to one Slack workspace. Comes back by itself until it is closed. */
class SlackLine {
  private socket: WebSocket | null = null;
  private closed = false;
  private failures = 0;
  private timer: NodeJS.Timeout | undefined;
  private renewal: NodeJS.Timeout | undefined;

  constructor(readonly organizationId: string, readonly version: number, private readonly bot: string, private readonly app: string) {
    void this.open();
  }

  private async open(): Promise<void> {
    if (this.closed) return;
    try {
      const { url } = await slack<{ url: string }>(this.app, 'apps.connections.open');
      const host = new URL(url);
      if (!process.env.LUMEY_SLACK_API_URL && (host.protocol !== 'wss:' || !/(^|\.)slack\.com$/.test(host.hostname))) throw new Error('Slack gave an unexpected address');
      if (this.closed) return;
      const s = (this.socket = new WebSocket(url));
      s.onmessage = (e) => void this.hear(s, String(e.data)).catch((err) => logger.warn({ err }, '[slack] could not handle a message'));
      s.onclose = () => this.again();
      s.onerror = () => s.close();
      clearTimeout(this.renewal);
      this.renewal = setTimeout(() => {
        s.onclose = null; // the new line replaces it, whether or not this one still answers
        s.close();
        void this.open();
      }, RENEW_MS);
      this.renewal.unref();
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : err, organizationId: this.organizationId }, '[slack] could not connect; trying again');
      this.again();
    }
  }

  private again(): void {
    if (this.closed) return;
    clearTimeout(this.timer);
    clearTimeout(this.renewal);
    this.timer = setTimeout(() => void this.open(), Math.min(60_000, 1_000 * 2 ** this.failures++));
    this.timer.unref();
  }

  private async hear(s: WebSocket, raw: string): Promise<void> {
    const m = JSON.parse(raw) as { type?: string; envelope_id?: string; payload?: Press };
    if (m.type === 'hello') this.failures = 0;
    if (m.type === 'disconnect') return s.close(); // Slack renews connections every few hours
    if (!m.envelope_id) return;
    s.send(JSON.stringify({ envelope_id: m.envelope_id })); // within three seconds, or Slack shows an error
    if (m.type !== 'interactive' || !m.payload) return;
    const said = await pressed(this.organizationId, m.payload);
    const { channel_id: channel, message_ts: ts } = m.payload.container ?? {};
    if (said && channel && ts) await slack(this.bot, 'chat.update', { channel, ts, text: said, blocks: [{ type: 'section', text: { type: 'plain_text', emoji: false, text: said } }] });
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.renewal);
    this.socket?.close();
  }
}

const lines = new Map<string, SlackLine>();

/** Open, renew and close connections so they match what is set up now. */
export async function syncSlackLines(): Promise<void> {
  const wanted = await prisma.alertChannel.findMany({ where: { kind: 'SLACK', enabled: true, includeDetails: true, appTokenSealed: { not: null }, secretSealed: { not: null } } });
  for (const [id, line] of lines) {
    if (!wanted.some((c) => c.id === id && fingerprint(c) === line.version)) { line.close(); lines.delete(id); }
  }
  for (const c of wanted) if (!lines.has(c.id)) lines.set(c.id, new SlackLine(c.organizationId, fingerprint(c), openSecret(c.secretSealed!), openSecret(c.appTokenSealed!)));
}

/** Changes only when a token does: an error note on the channel must not cut the line. */
const fingerprint = (c: { secretSealed: string | null; appTokenSealed: string | null }): number => [...`${c.secretSealed}|${c.appTokenSealed}`].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) | 0, 7);

let timer: NodeJS.Timeout | undefined;
export const slackButtons = {
  start(everyMs = 20_000): void {
    const look = () => void syncSlackLines().catch((err) => logger.warn({ err }, '[slack] could not look up connections'));
    if (!timer) { timer = setInterval(look, everyMs); timer.unref(); look(); }
  },
  stop(): void {
    clearInterval(timer);
    timer = undefined;
    for (const l of lines.values()) l.close();
    lines.clear();
  },
};

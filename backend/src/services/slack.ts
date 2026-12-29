/** The few Slack calls alerts need. */
const TIMEOUT_MS = 15_000;

/** Slack's own address, unless a test points somewhere else. */
export const slackBase = (): string => process.env.LUMEY_SLACK_API_URL || 'https://slack.com/api';

export class SlackError extends Error {
  constructor(readonly code: string, readonly permanent: boolean) {
    super(SAID[code] ?? `Slack said: ${code}`);
  }
}

const SAID: Record<string, string> = {
  invalid_auth: 'Slack does not accept this token.', not_authed: 'Slack does not accept this token.', token_revoked: 'This Slack token was revoked.', account_inactive: 'This Slack token was revoked.',
  missing_scope: 'The Slack app lacks a permission. It needs chat:write and users:read.email.', users_not_found: 'Nobody in Slack has your email address.',
  not_allowed_token_type: 'That is the wrong kind of Slack token.',
};
const PERMANENT = new Set(['channel_not_found', 'user_not_found', 'users_not_found', 'is_archived', 'user_disabled', 'invalid_blocks']);

export async function slack<T = Record<string, unknown>>(token: string, method: string, body: Record<string, unknown> = {}): Promise<T> {
  const form = method === 'users.lookupByEmail'; // one of the calls that does not read JSON
  const res = await fetch(`${slackBase()}/${method}`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { authorization: `Bearer ${token}`, 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json; charset=utf-8' },
    body: form ? new URLSearchParams(body as Record<string, string>).toString() : JSON.stringify(body),
  });
  if (!res.ok) throw new SlackError(res.status === 429 ? 'too many messages right now' : `status ${res.status}`, false);
  const said = (await res.json()) as { ok: boolean; error?: string };
  if (!said.ok) throw new SlackError(said.error ?? 'unknown error', PERMANENT.has(said.error ?? ''));
  return said as T;
}

/** Text that Slack shows as it is: no links, mentions or formatting from someone else's words. */
export const plainText = (text: string, max: number) => ({ type: 'plain_text' as const, emoji: false, text: text.length > max ? `${text.slice(0, max - 1)}…` : text || ' ' });

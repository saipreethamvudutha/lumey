/**
 * How much of the models each part of an organization may use: the whole of it, a project,
 * a team, a person (for work they asked for) or an agent.
 *
 *   per month   dollars on hosted models, and tokens on any model. Reached = the next request
 *               is refused. Requests already under way finish, so the last ones can go a little over.
 *   per minute  requests and tokens. Reached = the next request waits for the next minute.
 *
 * Every limit that covers a request must have room. Months are read from the request log, the
 * same rows the reports show. Minutes are counted in one database statement per limit, so the
 * numbers hold when several servers run agents.
 */
import { GatewayLimitScope, Prisma, UserRole, type GatewayLimit } from '@prisma/client';
import prisma from '../config/database';
import { logger } from '../lib/logger';
import { NotFoundError, ValidationError } from '../utils/errors';
import { monthStartUtc } from './gatewayBudget.service';
import { createNotification } from './notification.service';

/** Who a request is for. */
export interface UsedFor {
  organizationId: string;
  projectId?: string | null;
  teamId?: string | null;
  requestedById?: string | null;
  agentId?: string | null;
}

const COLUMN = { PROJECT: 'projectId', TEAM: 'teamId', PERSON: 'requestedById', AGENT: 'agentId' } as const;
const WARN_AT = 80;

const scopeWhere = (l: Pick<GatewayLimit, 'organizationId' | 'scope' | 'scopeId'>): Prisma.ModelRequestLogWhereInput => ({
  organizationId: l.organizationId, ...(l.scope === 'ORGANIZATION' ? {} : { [COLUMN[l.scope]]: l.scopeId }),
});

export async function limitsCovering(who: UsedFor): Promise<GatewayLimit[]> {
  const scopes: [GatewayLimitScope, string | null | undefined][] = [
    ['ORGANIZATION', who.organizationId], ['PROJECT', who.projectId], ['TEAM', who.teamId], ['PERSON', who.requestedById], ['AGENT', who.agentId],
  ];
  const rows = await prisma.gatewayLimit.findMany({
    where: { organizationId: who.organizationId, enabled: true, OR: scopes.flatMap(([scope, scopeId]) => (scopeId ? [{ scope, scopeId }] : [])) },
    orderBy: { id: 'asc' }, // always the same order, so two requests never wait for each other's rows
  });
  return rows ?? [];
}

async function spentThisMonth(l: GatewayLimit): Promise<number> {
  const sum = await prisma.modelRequestLog.aggregate({ _sum: { estimatedCostUsdMicros: true }, where: { ...scopeWhere(l), providerKind: 'FRONTIER', createdAt: { gte: monthStartUtc() } } });
  return sum._sum.estimatedCostUsdMicros ?? 0;
}

async function tokensThisMonth(l: GatewayLimit): Promise<number> {
  const sum = await prisma.modelRequestLog.aggregate({ _sum: { inputTokens: true, outputTokens: true }, where: { ...scopeWhere(l), createdAt: { gte: monthStartUtc() } } });
  return (sum._sum.inputTokens ?? 0) + (sum._sum.outputTokens ?? 0);
}

const dollars = (micros: number) => `$${(micros / 1e6).toFixed(2)}`;

async function nameOf(l: Pick<GatewayLimit, 'scope' | 'scopeId'>): Promise<string> {
  const id = l.scopeId;
  switch (l.scope) {
    case 'ORGANIZATION': return 'the organization';
    case 'PROJECT': return `project ${(await prisma.project.findUnique({ where: { id }, select: { name: true } }))?.name ?? '(deleted)'}`;
    case 'TEAM': return `team ${(await prisma.agentTeam.findUnique({ where: { id }, select: { name: true } }))?.name ?? '(deleted)'}`;
    default: return (await prisma.user.findUnique({ where: { id }, select: { name: true } }))?.name ?? '(deleted)';
  }
}

/**
 * Why a hosted request may not be made now, or null. `priced` says whether its cost can be
 * counted: with a dollar limit in place, a model without a price is refused, not let through unseen.
 */
export async function hostedSpendProblem(who: UsedFor, priced: boolean, among?: GatewayLimit[]): Promise<string | null> {
  for (const l of among ?? await limitsCovering(who)) {
    if (l.monthlyUsdMicros == null) continue;
    const limit = Number(l.monthlyUsdMicros);
    if (!priced && limit > 0) return `the spending limit for ${await nameOf(l)} cannot be kept, because this model has no price. Set its price on the Gateway page`;
    const spent = await spentThisMonth(l);
    if (spent >= limit) {
      await warn(l, 100);
      return `${await nameOf(l)} has used its ${dollars(limit)} for hosted models this month`;
    }
    if (spent * 100 >= limit * WARN_AT) await warn(l, WARN_AT);
  }
  return null;
}

/** Why no request at all may be made now, or null. */
export async function tokenProblem(limits: GatewayLimit[]): Promise<string | null> {
  for (const l of limits) {
    if (l.monthlyTokens == null) continue;
    const limit = Number(l.monthlyTokens);
    const used = await tokensThisMonth(l);
    if (used >= limit) {
      await warn(l, 100);
      return `${await nameOf(l)} has used its ${limit.toLocaleString('en-US')} tokens for this month`;
    }
    if (used * 100 >= limit * WARN_AT) await warn(l, WARN_AT);
  }
  return null;
}

/** Tell the people who can do something about it. Each month and level once, whichever server notices. */
async function warn(l: GatewayLimit, percent: number): Promise<void> {
  try {
    const month = new Date().toISOString().slice(0, 7);
    const { count } = await prisma.gatewayLimit.updateMany({
      where: { id: l.id, OR: [{ warnedMonth: null }, { warnedMonth: { not: month } }, { warnedPercent: { lt: percent } }] },
      data: { warnedMonth: month, warnedPercent: percent },
    });
    if (!count) return;
    const admins = await prisma.user.findMany({ where: { organizationId: l.organizationId, role: UserRole.SUPER_ADMIN, isActive: true, userType: 'HUMAN' }, select: { id: true } });
    const name = await nameOf(l);
    const title = percent >= 100 ? `Limit reached: ${name}` : `${percent}% of a limit used: ${name}`;
    const body = percent >= 100 ? 'Its agents cannot use the models this limit covers until next month, or until you raise it.' : 'At this rate the limit may be reached before the month ends.';
    // A person's own limit concerns them too, but only super admins can open the page.
    const people = [...admins.map((a) => ({ id: a.id, link: '/admin/gateway' as string | undefined })), ...(l.scope === 'PERSON' && !admins.some((a) => a.id === l.scopeId) ? [{ id: l.scopeId, link: undefined }] : [])];
    for (const p of people) await createNotification({ userId: p.id, type: 'gateway_limit', title, body, link: p.link });
  } catch (err) {
    logger.warn({ err, limitId: l.id }, '[gateway] could not warn about a limit');
  }
}

const minuteOf = (at: number) => new Date(Math.floor(at / 60_000) * 60_000);

export interface MinuteSlot {
  /** Replace the estimate with what was really used. */
  settle(tokens: number): Promise<void>;
}

/** Count a request against this minute, or return null when one of the limits is full. All limits or none. */
export async function takeMinute(limits: GatewayLimit[], tokens: number, now = Date.now()): Promise<MinuteSlot | null> {
  const counted = limits.filter((l) => l.requestsPerMinute != null || l.tokensPerMinute != null);
  if (!counted.length) return { settle: async () => undefined };
  const minute = minuteOf(now);
  const ids = counted.map((l) => l.id);
  await prisma.gatewayLimitMinute.createMany({ data: ids.map((limitId) => ({ limitId, minute })), skipDuplicates: true });
  // One statement: lock the rows, look at all of them, and count only when every limit has room.
  // A single request larger than a whole limit may pass alone. It could never run otherwise.
  const taken = await prisma.$executeRaw`
    WITH held AS (
      SELECT m."limitId", m."requests", m."tokens",
             (l."requestsPerMinute" IS NULL OR m."requests" < l."requestsPerMinute")
               AND (l."tokensPerMinute" IS NULL OR m."requests" = 0 OR m."tokens" + ${tokens} <= l."tokensPerMinute") AS fits
      FROM "gateway_limit_minutes" m JOIN "gateway_limits" l ON l."id" = m."limitId"
      WHERE m."minute" = ${minute} AND m."limitId" IN (${Prisma.join(ids)})
      ORDER BY m."limitId" FOR UPDATE OF m
    )
    UPDATE "gateway_limit_minutes" m SET "requests" = held."requests" + 1, "tokens" = held."tokens" + ${tokens}
    FROM held
    WHERE m."limitId" = held."limitId" AND m."minute" = ${minute} AND (SELECT bool_and(fits) FROM held)`;
  if (!taken) return null;
  return {
    settle: async (actual) => {
      if (actual !== tokens) await prisma.gatewayLimitMinute.updateMany({ where: { limitId: { in: ids }, minute }, data: { tokens: { increment: actual - tokens } } });
      // Minutes long gone say nothing any more.
      if (Math.random() < 0.01) await prisma.gatewayLimitMinute.deleteMany({ where: { minute: { lt: new Date(now - 3_600_000) } } });
    },
  };
}

// ─── What people see and set ───

export interface LimitInput {
  scope: GatewayLimitScope;
  scopeId?: string;
  monthlyUsdMicros?: number | null;
  monthlyTokens?: number | null;
  requestsPerMinute?: number | null;
  tokensPerMinute?: number | null;
  enabled?: boolean;
}

async function assertScope(organizationId: string, scope: GatewayLimitScope, id: string): Promise<void> {
  const found = scope === 'ORGANIZATION' ? id === organizationId
    : scope === 'PROJECT' ? await prisma.project.count({ where: { id, organizationId } })
      : scope === 'TEAM' ? await prisma.agentTeam.count({ where: { id, organizationId } })
        : await prisma.user.count({ where: { id, organizationId, userType: scope === 'AGENT' ? 'AGENT' : 'HUMAN' } });
  if (!found) throw new NotFoundError({ ORGANIZATION: 'Organization', PROJECT: 'Project', TEAM: 'Team', PERSON: 'Person', AGENT: 'Agent' }[scope]);
}

export async function saveLimit(organizationId: string, input: LimitInput) {
  const scopeId = input.scope === 'ORGANIZATION' ? organizationId : input.scopeId;
  if (!scopeId) throw new ValidationError('Say what the limit is for.');
  await assertScope(organizationId, input.scope, scopeId);
  const values = {
    monthlyUsdMicros: input.monthlyUsdMicros ?? null, monthlyTokens: input.monthlyTokens ?? null,
    requestsPerMinute: input.requestsPerMinute ?? null, tokensPerMinute: input.tokensPerMinute ?? null, enabled: input.enabled ?? true,
  };
  if ([values.monthlyUsdMicros, values.monthlyTokens, values.requestsPerMinute, values.tokensPerMinute].every((v) => v === null)) throw new ValidationError('Set at least one number.');
  const key = { organizationId, scope: input.scope, scopeId };
  const row = await prisma.gatewayLimit.upsert({
    where: { organizationId_scope_scopeId: key }, create: { ...key, ...values },
    update: { ...values, warnedMonth: null, warnedPercent: 0 }, // a new number deserves a new warning
  });
  return (await describe([row]))[0];
}

export async function removeLimit(organizationId: string, id: string): Promise<{ scope: string; scopeId: string }> {
  const row = await prisma.gatewayLimit.findFirst({ where: { id, organizationId } });
  if (!row) throw new NotFoundError('Limit');
  await prisma.gatewayLimit.delete({ where: { id } });
  return { scope: row.scope, scopeId: row.scopeId };
}

async function describe(rows: GatewayLimit[]) {
  const minute = minuteOf(Date.now());
  return Promise.all(rows.map(async (l) => {
    const now = await prisma.gatewayLimitMinute.findUnique({ where: { limitId_minute: { limitId: l.id, minute } } });
    return {
      id: l.id, scope: l.scope, scopeId: l.scopeId, name: await nameOf(l), enabled: l.enabled,
      monthlyUsdMicros: l.monthlyUsdMicros == null ? null : Number(l.monthlyUsdMicros), monthlyTokens: l.monthlyTokens == null ? null : Number(l.monthlyTokens),
      requestsPerMinute: l.requestsPerMinute, tokensPerMinute: l.tokensPerMinute,
      used: { usdMicros: await spentThisMonth(l), tokens: await tokensThisMonth(l), requestsThisMinute: now?.requests ?? 0, tokensThisMinute: now?.tokens ?? 0 },
    };
  }));
}

export async function listLimits(organizationId: string) {
  return describe(await prisma.gatewayLimit.findMany({ where: { organizationId }, orderBy: [{ scope: 'asc' }, { createdAt: 'asc' }] }));
}

/** Who used what in the last days, most expensive first. */
export async function usageBy(organizationId: string, scope: Exclude<GatewayLimitScope, 'ORGANIZATION'>, days: number) {
  const column = COLUMN[scope];
  const rows = await prisma.modelRequestLog.groupBy({
    by: [column], where: { organizationId, createdAt: { gte: new Date(Date.now() - days * 86_400_000) } },
    _count: { _all: true }, _sum: { estimatedCostUsdMicros: true, inputTokens: true, outputTokens: true },
  });
  const named = await Promise.all(rows.map(async (r) => {
    const id = r[column];
    return {
      id, name: id ? (await nameOf({ scope, scopeId: id })).replace(/^(project|team) /, '') : scope === 'TEAM' ? 'Outside team missions' : 'Not known',
      requests: r._count._all, tokens: (r._sum.inputTokens ?? 0) + (r._sum.outputTokens ?? 0), usdMicros: r._sum.estimatedCostUsdMicros ?? 0,
    };
  }));
  return named.sort((a, b) => b.usdMicros - a.usdMicros || b.tokens - a.tokens).slice(0, 50);
}

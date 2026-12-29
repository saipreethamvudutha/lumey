/** Several connections and usage limits, against real Postgres and a scripted model server. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { User, UserRole } from '@prisma/client';
import { disconnectTestPrisma, ensureTestOrg, getTestPrisma, prepareSchema, resetDb } from './harness';
import { startScriptedModel } from './scriptedModel';
import { errorHandler } from '../../middleware/errorHandler';
import gatewayRoutes from '../../modules/agent-runtime/gateway.routes';
import { resetHealthCache } from '../../modules/agent-runtime/runtime/model/modelHealth';
import { routedModelClientForRun } from '../../modules/agent-runtime/runtime/model/factory';
import { limitModelClient } from '../../modules/agent-runtime/runtime/model/limitedClient';
import { rulesOverChoice } from '../../modules/agent-runtime/runtime/model/routingPolicy';
import { modelChoices } from '../../modules/agent-runtime/modelChoice';
import { envWithOrgProviders } from '../../services/modelProviderConfig.service';
import { limitsCovering, saveLimit, takeMinute } from '../../services/gatewayLimit.service';
import { sealSecret } from '../../lib/secretBox';
import { syncPermissionDefinitions } from '../../services/permissionSync.service';
import { generateAccessToken } from '../../utils/jwt';

const prisma = getTestPrisma();
const app = express().use(express.json()).use('/api/v1', gatewayRoutes).use(errorHandler);
type Server = Awaited<ReturnType<typeof startScriptedModel>>;
let one: Server;
let two: Server;
let org: string;
let boss: User;
let kim: User;
let projectId: string;
let n = 0;

const DOWN = 'http://127.0.0.1:9/v1';
const ask = { messages: [{ role: 'user' as const, content: 'hello' }] };
const person = (name: string, role: UserRole, organizationId = org) => prisma.user.create({ data: { email: `${name}${++n}@example.com`, name, passwordHash: 'x', role, organizationId } });
const call = (u: User, method: 'get' | 'post' | 'put' | 'delete', url: string, body?: object) =>
  request(app)[method](`/api/v1${url}`).set({ Authorization: `Bearer ${generateAccessToken({ userId: u.id, role: u.role, tv: u.tokenVersion })}` }).send(body);
/** Straight into the table: the API insists on HTTPS for hosted models, and a test server has none. */
const connect = (slot: string, url: string, model: string, over: object = {}) => prisma.modelProviderConfig.create({
  data: { organizationId: org, kind: slot.split(':')[0], slot, baseUrl: url, model, label: slot.split(':')[1] ?? null, apiKeySealed: sealSecret(`key-of-${model}`), priceInputPerMTok: 3_000_000, priceOutputPerMTok: 15_000_000, ...over },
});
const client = (over: object = {}) => routedModelClientForRun({ organizationId: org, projectId, requestedById: kim.id, ...over }, {});
const logs = async (count: number) => {
  await expect.poll(() => prisma.modelRequestLog.count()).toBe(count);
  return prisma.modelRequestLog.findMany({ orderBy: { createdAt: 'asc' } });
};
/** Something already used this month. */
const used = (over: object) => prisma.modelRequestLog.create({ data: { organizationId: org, providerKind: 'FRONTIER', model: 'm', outcome: 'ok', routeDecision: {}, ...over } });

beforeAll(async () => {
  await prepareSchema();
  one = await startScriptedModel(() => 'one');
  two = await startScriptedModel(() => 'two');
});
beforeEach(async () => {
  await resetDb();
  resetHealthCache();
  one.asked.length = 0;
  two.asked.length = 0;
  org = await ensureTestOrg();
  await syncPermissionDefinitions();
  [boss, kim] = [await person('Boss', 'SUPER_ADMIN'), await person('Kim', 'ENGINEER')];
  projectId = (await prisma.project.create({ data: { organizationId: org, name: 'Calc', slug: `calc-${++n}`, category: 'PLATFORM', phase: 'DEVELOPMENT' } })).id;
});
afterAll(async () => {
  await Promise.all([one.close(), two.close()]);
  await disconnectTestPrisma();
});

describe('several paid providers at once', () => {
  it('sends each model to the connection that has it, with its own price', async () => {
    await connect('FRONTIER', one.url, 'opus');
    await connect('FRONTIER:Second', two.url, 'gpt', { priceInputPerMTok: 1_000_000, priceOutputPerMTok: 0 });
    expect((await (await client({ preferredModel: 'gpt', preferredTier: 'FRONTIER' })).complete(ask)).content).toBe('two');
    expect((await (await client({ preferredModel: 'opus', preferredTier: 'FRONTIER' })).complete(ask)).content).toBe('one');
    const rows = await logs(2);
    // 100 tokens in and 20 out: 100 at $1 per million, and 100 at $3 plus 20 at $15.
    expect(rows.map((r) => [r.connection, r.model, r.estimatedCostUsdMicros, r.projectId, r.requestedById])).toEqual([['Second', 'gpt', 100, projectId, kim.id], [null, 'opus', 600, projectId, kim.id]]);
  });

  it('lists each model once for people to pick, and names the connection', async () => {
    await connect('FRONTIER', one.url, 'opus');
    await connect('FRONTIER:Second', two.url, 'gpt');
    await connect('FRONTIER:Third', two.url, 'opus');
    const hosted = (await modelChoices({ organizationId: org, role: 'SUPER_ADMIN' })).filter((m) => m.hosted);
    expect(hosted.map((m) => [m.name, m.connection ?? null])).toEqual([['opus', null], ['gpt', 'Second']]);
  });

  it('follows a rule that names a connection, and never swaps in another one when it is gone', async () => {
    await connect('FRONTIER', one.url, 'opus');
    const second = await connect('FRONTIER:Second', two.url, 'gpt', { backup: true });
    const rule = await prisma.modelRoutePolicy.create({ data: { organizationId: org, name: 'second only', matchRules: {}, orderedTargets: [{ kind: 'FRONTIER', connectionId: second.id }], fallbackRules: { strict: true }, budgetRules: {} } });
    expect((await (await client()).complete(ask)).content).toBe('two');
    expect(await rulesOverChoice(org, {}, await envWithOrgProviders(org, {}))).toMatchObject([{ name: 'second only', model: 'gpt' }]);
    await prisma.modelProviderConfig.delete({ where: { id: second.id } });
    await expect(client()).rejects.toThrow(/second only.*connection-gone/);
    await prisma.modelRoutePolicy.delete({ where: { id: rule.id } });
    expect(one.asked).toHaveLength(0);
  });

  it('uses another company only when a person marked it as a backup', async () => {
    await connect('FRONTIER', DOWN, 'opus');
    const second = await connect('FRONTIER:Second', two.url, 'gpt');
    expect((await client()).model).toBe('opus'); // down, but nobody allowed anything else
    await prisma.modelProviderConfig.update({ where: { id: second.id }, data: { backup: true } });
    resetHealthCache();
    expect((await (await client()).complete(ask)).content).toBe('two');
    expect((await logs(1))[0].routeDecision).toMatchObject({ source: 'fallback', fallback: { from: 'FRONTIER', to: 'FRONTIER (Second)' } });
  });

  it('is managed by a super admin only, never shows a key, and keeps a main connection', async () => {
    const body = { kind: 'FRONTIER', baseUrl: 'https://api.one.example/v1', model: 'a', apiKey: 'sk-secret-1' };
    await call(kim, 'post', '/gateway/connections', body).expect(403);
    const first = (await call(boss, 'post', '/gateway/connections', body).expect(201)).body.data;
    expect(first).toMatchObject({ main: true, hasApiKey: true });
    await call(boss, 'post', '/gateway/connections', { ...body, model: 'b' }).expect(400); // needs a name now
    const second = (await call(boss, 'post', '/gateway/connections', { ...body, baseUrl: 'https://api.two.example/v1', model: 'b', label: 'Two', price: { input: 1, output: 2, cached: null } }).expect(201)).body.data;
    expect(second).toMatchObject({ main: false, label: 'Two', price: { input: 1, output: 2 } });
    await call(boss, 'put', `/gateway/connections/${second.id}`, { baseUrl: 'https://evil.example/v1', model: 'b' }).expect(400);
    const list = await call(boss, 'get', '/gateway/providers').expect(200);
    expect(JSON.stringify(list.body)).not.toMatch(/sk-secret|v1:/);
    await call(boss, 'delete', `/gateway/connections/${first.id}`).expect(200);
    expect((await call(boss, 'get', '/gateway/providers')).body.data).toMatchObject([{ id: second.id, main: true }]);
    const outsider = await person('Out', 'SUPER_ADMIN', (await prisma.organization.create({ data: { name: 'Other', slug: `other-${++n}` } })).id);
    await call(outsider, 'delete', `/gateway/connections/${second.id}`).expect(404);
    expect(await prisma.activity.count({ where: { action: { in: ['added_model_connection', 'removed_model_connection'] } } })).toBe(3);
  });
});

describe('monthly limits', () => {
  beforeEach(() => connect('FRONTIER', one.url, 'opus'));

  it.each([['PROJECT', 'projectId'], ['PERSON', 'requestedById'], ['TEAM', 'teamId'], ['AGENT', 'agentId']] as const)('stops one %s and nobody else', async (scope, column) => {
    const id = { PROJECT: projectId, PERSON: kim.id, TEAM: 'team-1', AGENT: 'agent-1' }[scope];
    await prisma.gatewayLimit.create({ data: { organizationId: org, scope, scopeId: id, monthlyUsdMicros: 1_000 } });
    const running = await client({ [column]: id }); // it began while there was money
    await used({ [column]: id, estimatedCostUsdMicros: 1_000 });
    await expect(running.complete(ask)).rejects.toThrow(/Usage limit: .*has used its \$0\.00 for hosted models this month/);
    await expect(client({ [column]: id })).rejects.toThrow(/no sovereign tier/);
    expect(one.asked).toHaveLength(0);
    expect((await (await client({ [column]: 'someone-else' })).complete(ask)).content).toBe('one');
  });

  it('moves work to the organization\'s own model when the money is gone', async () => {
    await connect('SELF_HOSTED', two.url, 'mine');
    await prisma.gatewayLimit.create({ data: { organizationId: org, scope: 'ORGANIZATION', scopeId: org, monthlyUsdMicros: 0 } });
    expect((await (await client({ preferredModel: 'opus', preferredTier: 'FRONTIER' })).complete(ask)).content).toBe('two');
  });

  it('refuses a model without a price when money is limited, because it could not be counted', async () => {
    await prisma.modelProviderConfig.updateMany({ data: { priceInputPerMTok: null } });
    await saveLimit(org, { scope: 'ORGANIZATION', monthlyUsdMicros: 5_000_000 });
    await expect(client()).rejects.toThrow(/no price/);
  });

  it('does not count last month, and counts tokens on every model', async () => {
    await saveLimit(org, { scope: 'PROJECT', scopeId: projectId, monthlyTokens: 1_000 });
    await used({ projectId, inputTokens: 5_000, createdAt: new Date(Date.now() - 40 * 86_400_000) });
    const c = await client();
    await c.complete(ask);
    await used({ projectId, providerKind: 'LOCAL', inputTokens: 900, outputTokens: 100 });
    await expect(c.complete(ask)).rejects.toThrow(/project Calc has used its 1,000 tokens/);
  });

  it('warns once at 80 percent and once at the end', async () => {
    await saveLimit(org, { scope: 'PERSON', scopeId: kim.id, monthlyUsdMicros: 1_000_000 });
    const c = await client();
    await used({ requestedById: kim.id, estimatedCostUsdMicros: 850_000 });
    await Promise.all([c.complete(ask), c.complete(ask), c.complete(ask)]);
    await used({ requestedById: kim.id, estimatedCostUsdMicros: 200_000 });
    await expect(c.complete(ask)).rejects.toThrow();
    await expect(c.complete(ask)).rejects.toThrow();
    const told = await prisma.notification.findMany({ where: { type: 'gateway_limit' }, orderBy: { createdAt: 'asc' } });
    expect(told.filter((t) => t.userId === kim.id).map((t) => t.title)).toEqual(['80% of a limit used: Kim', 'Limit reached: Kim']);
    expect(told.filter((t) => t.userId === boss.id)).toHaveLength(2);
  });
});

describe('limits per minute', () => {
  const at = Date.UTC(2026, 0, 1, 12, 0, 30);

  it('never lets more requests through than the limit, however many ask at once', async () => {
    await saveLimit(org, { scope: 'ORGANIZATION', requestsPerMinute: 5 });
    await saveLimit(org, { scope: 'PROJECT', scopeId: projectId, requestsPerMinute: 100 });
    const limits = await limitsCovering({ organizationId: org, projectId });
    expect(limits).toHaveLength(2);
    const got = await Promise.all(Array.from({ length: 60 }, () => takeMinute(limits, 10, at)));
    expect(got.filter(Boolean)).toHaveLength(5);
    // A request that was refused by one limit is not counted against the other.
    expect((await prisma.gatewayLimitMinute.findMany()).map((m) => m.requests)).toEqual([5, 5]);
    expect(await takeMinute(limits, 10, at + 60_000)).not.toBeNull();
  });

  it('counts the tokens really used, and lets one very large request pass alone', async () => {
    await saveLimit(org, { scope: 'ORGANIZATION', tokensPerMinute: 1_000 });
    const limits = await limitsCovering({ organizationId: org });
    const big = await takeMinute(limits, 5_000, at);
    expect(big).not.toBeNull();
    expect(await takeMinute(limits, 1, at)).toBeNull();
    await big!.settle(900);
    expect(await takeMinute(limits, 101, at)).toBeNull();
    expect(await takeMinute(limits, 100, at)).not.toBeNull();
  });

  it('waits for the next minute instead of failing, and stops waiting when the run is cancelled', async () => {
    await saveLimit(org, { scope: 'ORGANIZATION', requestsPerMinute: 1 });
    await connect('FRONTIER', one.url, 'opus');
    let now = at;
    const waits: number[] = [];
    const base = await client();
    const c = limitModelClient({ ...base, model: 'x', complete: async () => ({ content: 'ok', toolCalls: [], finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'x' }), stream: base.stream }, { organizationId: org }, { hosted: false, priced: true }, {
      now: () => now, sleep: async (ms) => { waits.push(ms); now += ms; },
    });
    await c.complete(ask);
    await c.complete(ask);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThanOrEqual(30_000);
    expect(waits[0]).toBeLessThan(32_001);

    await prisma.gatewayLimitMinute.deleteMany();
    const real = limitModelClient(base, { organizationId: org }, { hosted: false, priced: true });
    const minute = new Date(Math.floor(Date.now() / 60_000) * 60_000);
    const { id } = await prisma.gatewayLimit.findFirstOrThrow();
    await prisma.gatewayLimitMinute.createMany({ data: [0, 1].map((m) => ({ limitId: id, minute: new Date(minute.getTime() + m * 60_000), requests: 1 })) });
    const stop = new AbortController();
    const waiting = real.complete({ ...ask, signal: stop.signal });
    setTimeout(() => stop.abort(), 100);
    await expect(waiting).rejects.toThrow('aborted');
  });
});

describe('who sees and sets limits', () => {
  it('lets a super admin set them for things of their own organization, and shows what was used', async () => {
    await call(kim, 'put', '/gateway/limits', { scope: 'ORGANIZATION', requestsPerMinute: 5 }).expect(403);
    await call(boss, 'put', '/gateway/limits', { scope: 'PROJECT', scopeId: 'nope', monthlyTokens: 5 }).expect(404);
    await call(boss, 'put', '/gateway/limits', { scope: 'PROJECT', scopeId: projectId }).expect(400);
    const other = await prisma.organization.create({ data: { name: 'Other', slug: `other-${++n}` } });
    const theirs = await prisma.project.create({ data: { organizationId: other.id, name: 'Theirs', slug: `t-${n}`, category: 'PLATFORM', phase: 'DEVELOPMENT' } });
    await call(boss, 'put', '/gateway/limits', { scope: 'PROJECT', scopeId: theirs.id, monthlyTokens: 5 }).expect(404);
    await used({ projectId, estimatedCostUsdMicros: 250_000, inputTokens: 10, outputTokens: 5 });
    await call(boss, 'put', '/gateway/limits', { scope: 'PROJECT', scopeId: projectId, monthlyUsdMicros: 20_000_000_000 }).expect(200);
    const [limit] = (await call(boss, 'get', '/gateway/limits').expect(200)).body.data;
    expect(limit).toMatchObject({ name: 'project Calc', monthlyUsdMicros: 20_000_000_000, used: { usdMicros: 250_000, tokens: 15 } });
    expect((await call(boss, 'get', '/gateway/usage?by=PROJECT').expect(200)).body.data).toEqual([{ id: projectId, name: 'Calc', requests: 1, tokens: 15, usdMicros: 250_000 }]);
    await call(boss, 'delete', `/gateway/limits/${limit.id}`).expect(200);
    await call(boss, 'delete', `/gateway/limits/${limit.id}`).expect(404);
  });
});

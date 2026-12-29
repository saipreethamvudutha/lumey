/**
 * People overseeing agents, end to end: who may do what, what gets recorded, and what is shown.
 * Real Postgres, real HTTP routes, real runs. Only the model's words are scripted.
 */
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { User, UserRole } from '@prisma/client';
import { disconnectTestPrisma, ensureTestOrg, getTestPrisma, prepareSchema, resetDb } from './harness';
import { startScriptedModel, type Asked, type Said } from './scriptedModel';
import express from 'express';
import { ConfigEntitlements, ModuleRegistry } from '../../kernel';
import { errorHandler } from '../../middleware/errorHandler';
import { agentRuntimeModule } from '../../modules/agent-runtime';
import { teamModule } from '../../modules/team';
import agentSkillRoutes from '../../routes/agentSkill.routes';
import analyticsRoutes from '../../routes/analytics.routes';
import taskRoutes from '../../routes/task.routes';
import agentRoutes from '../../routes/agent.routes';
import userRoutes from '../../routes/user.routes';
import { generateAccessToken } from '../../utils/jwt';
import { RunWorkerPool } from '../../modules/agent-runtime/runWorker';
import { startRun } from '../../modules/agent-runtime/runOrchestrator';
import { ensureLumeys } from '../../modules/team/roster';
import { dispatchDueTasks } from '../../services/agentScheduler.service';
import { getAgentDigest } from '../../services/agentDigest.service';
import { getAgentInsights } from '../../services/agentInsights.service';
import { tellOverseer } from '../../services/overseer.service';
import { createTask } from '../../services/task.service';
import { syncPermissionDefinitions } from '../../services/permissionSync.service';
import { listMoves, moveCardAsAgent, recordCardMove } from '../../services/cardMoves';

const prisma = getTestPrisma();
const app = express();
app.use(express.json());
app.use('/api/v1', taskRoutes);
app.use('/api/v1', agentRoutes);
app.use('/api/v1/users', userRoutes);
app.use('/api/v1/analytics', analyticsRoutes);
app.use('/api/v1/agent-skills', agentSkillRoutes);
const modules = new ModuleRegistry(new ConfigEntitlements(undefined));
modules.register(agentRuntimeModule);
modules.register(teamModule);
modules.mount(app);
app.use(errorHandler);
let answer: (q: Asked) => Said;
let model: Awaited<ReturnType<typeof startScriptedModel>>;
let home: string;
let org: string;
let boss: User;
let kim: User;
let pat: User;
let projectId: string;
let byte: string;
let n = 0;

const person = (name: string, role: UserRole, organizationId = org) =>
  prisma.user.create({ data: { email: `${name}${++n}@example.com`, name, passwordHash: 'x', role, organizationId } });
const as = (u: User) => ({ Authorization: `Bearer ${generateAccessToken({ userId: u.id, role: u.role, tv: u.tokenVersion })}` });
const call = (u: User, method: 'get' | 'post' | 'put' | 'patch' | 'delete', url: string, body?: object) => request(app)[method](`/api/v1${url}`).set(as(u)).send(body);
const card = (over: object = {}) => prisma.task.create({ data: { projectId, title: 'A card', taskNumber: ++n, creatorId: boss.id, status: 'TODO', acceptanceCriteria: [{ id: '1', text: 'works', checked: false }], ...over } });
const allow = (userId: string, data: object) => prisma.agentPolicy.upsert({ where: { userId }, create: { userId, ...data }, update: data });
const oversee = (agentId: string, ownerId: string) => call(boss, 'put', `/crew/agents/${agentId}/owner`, { ownerId }).expect(200);

beforeAll(async () => {
  await prepareSchema();
  await modules.boot();
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-oversight-'));
  const repo = path.join(home, 'repo');
  await fs.mkdir(repo);
  await fs.writeFile(path.join(repo, 'README.md'), 'hello\n');
  for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'first']]) execFileSync('git', args, { cwd: repo });
  model = await startScriptedModel((q) => answer(q));
  Object.assign(process.env, { LUMEY_DATA_DIR: home, LUMEY_RUN_REPO_PATH: repo, LUMEY_LOCAL_MODEL: 'scripted', LUMEY_LOCAL_MODEL_URL: model.url });
});
beforeEach(async () => {
  await resetDb();
  model.asked.length = 0;
  answer = () => 'Done.';
  org = await ensureTestOrg();
  await syncPermissionDefinitions(); // what every server start does
  await ensureLumeys(org);
  [boss, kim, pat] = [await person('Boss', 'SUPER_ADMIN'), await person('Kim', 'ENGINEER'), await person('Pat', 'ENGINEER')];
  projectId = (await prisma.project.create({ data: { organizationId: org, name: 'Calc', slug: `calc-${++n}`, category: 'PLATFORM', phase: 'DEVELOPMENT', members: { create: [kim, pat].map((u) => ({ userId: u.id, role: 'ENGINEER' as const })) } } })).id;
  byte = (await prisma.user.findFirstOrThrow({ where: { organizationId: org, name: 'Byte' } })).id;
});
afterAll(async () => {
  await model.close();
  delete process.env.LUMEY_RUN_REPO_PATH;
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  await disconnectTestPrisma();
});

/** Run the queue until this card's newest run stops moving. */
async function settle(taskId: string) {
  const pool = new RunWorkerPool();
  pool.start({ concurrency: 1, leaseMs: 10_000, pollIntervalMs: 50, workerIdPrefix: `o-${++n}` });
  try {
    for (const end = Date.now() + 25_000; Date.now() < end; ) {
      const run = await prisma.agentRun.findFirst({ where: { taskId }, orderBy: { createdAt: 'desc' } });
      if (run && ['AWAITING_REVIEW', 'FAILED', 'SUCCEEDED', 'CANCELLED'].includes(run.status)) return run;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('the run never settled');
  } finally {
    await pool.stop();
  }
}
const eventually = async <T>(read: () => Promise<T>, ok: (x: T) => boolean): Promise<T> => {
  for (let i = 0; i < 60; i++) { const x = await read(); if (ok(x)) return x; await new Promise((r) => setTimeout(r, 50)); }
  return read();
};

describe('card moves', () => {
  it('records a person\'s move, with their reason, and shows it on the card', async () => {
    const t = await card({ assigneeId: kim.id });
    await call(kim, 'patch', `/tasks/${t.id}/status`, { status: 'IN_PROGRESS', reason: 'Starting today' }).expect(200);
    const { body } = await call(pat, 'get', `/tasks/${t.id}/moves`).expect(200);
    expect(body.data).toEqual([expect.objectContaining({ fromStatus: 'TODO', toStatus: 'IN_PROGRESS', source: 'BOARD', reason: 'Starting today', actor: expect.objectContaining({ id: kim.id, type: 'HUMAN' }) })]);
  });

  it('lets an agent move its card only while allowed, and never to Done', async () => {
    const t = await card();
    const move = (to: 'IN_PROGRESS' | 'IN_REVIEW' | 'DONE') => moveCardAsAgent({ taskId: t.id, to, agentId: byte, source: 'AGENT_TOOL', reason: 'x' });
    expect(await move('IN_PROGRESS')).toEqual({ moved: true });
    await allow(byte, { canMoveCards: false });
    expect(await move('IN_REVIEW')).toMatchObject({ moved: false });
    await allow(byte, { canMoveCards: true });
    expect(await move('DONE')).toMatchObject({ moved: false });
    // Even code that forgets to ask is stopped by the recorder, and its change undone.
    await expect(prisma.$transaction(async (tx) => {
      await tx.task.update({ where: { id: t.id }, data: { status: 'DONE' } });
      await recordCardMove(tx, { taskId: t.id, from: 'IN_PROGRESS', to: 'DONE', actorId: byte, source: 'BOARD' });
    })).rejects.toThrow();
    expect((await prisma.task.findUniqueOrThrow({ where: { id: t.id } })).status).toBe('IN_PROGRESS');
  });

  it('asks the overseer to review what their agent finished, and approving it ends the run', async () => {
    await oversee(byte, kim.id);
    const t = await card({ assigneeId: byte, acceptanceCriteria: [{ id: '1', text: 'works', done: true }] });
    await startRun({ taskId: t.id, agentId: byte });
    expect((await settle(t.id)).status).toBe('AWAITING_REVIEW');
    const waiting = await eventually(() => prisma.task.findUniqueOrThrow({ where: { id: t.id } }), (x) => x.status === 'IN_REVIEW');
    expect(waiting).toMatchObject({ status: 'IN_REVIEW', reviewerId: kim.id });
    expect((await call(pat, 'post', `/tasks/${t.id}/review-decision`, { decision: 'APPROVE' })).status).toBe(403);
    await call(kim, 'post', `/tasks/${t.id}/review-decision`, { decision: 'APPROVE' }).expect(200);
    expect((await prisma.task.findUniqueOrThrow({ where: { id: t.id } })).status).toBe('DONE');
    expect((await prisma.agentRun.findFirstOrThrow({ where: { taskId: t.id } })).status).toBe('SUCCEEDED');
  });

  it('cannot be rewritten afterwards', async () => {
    const t = await card();
    await moveCardAsAgent({ taskId: t.id, to: 'IN_PROGRESS', agentId: byte, source: 'RUN' });
    await expect(prisma.taskStatusHistory.updateMany({ data: { reason: 'something else' } })).rejects.toThrow();
  });

  it('hides agents from people who may not see them, and everything from other organizations', async () => {
    const t = await card();
    await moveCardAsAgent({ taskId: t.id, to: 'IN_PROGRESS', agentId: byte, source: 'RUN', reason: 'secret plan' });
    const seen = await call(pat, 'get', `/tasks/${t.id}/moves`).expect(200);
    expect(seen.body.data[0]).toMatchObject({ actor: null, reason: null, source: null });
    expect((await call(pat, 'get', '/card-moves').expect(200)).body.data.moves).toEqual([]);
    const other = await prisma.organization.create({ data: { name: 'Other', slug: `other-${++n}` } });
    const stranger = await person('Stranger', 'SUPER_ADMIN', other.id);
    expect((await listMoves(stranger)).moves).toEqual([]);
    expect((await call(stranger, 'get', `/tasks/${t.id}/moves`)).status).toBeGreaterThanOrEqual(403);
  });
});

describe('overseers', () => {
  it('are chosen by a super admin, and can then see agents', async () => {
    await call(kim, 'put', `/crew/agents/${byte}/owner`, { ownerId: kim.id }).expect(403);
    await oversee(byte, kim.id);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: kim.id } })).canViewAgents).toBe(true);
    const mine = (await call(kim, 'get', '/oversight').expect(200)).body.data;
    expect(mine.agents.map((a: { name: string }) => a.name)).toEqual(['Byte']);
  });

  it('refuses clients, agents and people from elsewhere', async () => {
    const other = await prisma.organization.create({ data: { name: 'Other', slug: `other-${++n}` } });
    for (const u of [await person('Client', 'CLIENT'), await person('Stranger', 'ENGINEER', other.id), { id: byte }]) {
      expect((await call(boss, 'put', `/crew/agents/${byte}/owner`, { ownerId: u.id })).status).toBe(400);
    }
  });

  it('can restrain their own agent freely, but not give it more reach', async () => {
    await oversee(byte, kim.id);
    const set = (u: User, body: object) => call(u, 'patch', `/crew/agents/${byte}/settings`, body);
    await set(pat, { canMoveCards: false }).expect(403);
    await set(kim, { canMoveCards: false }).expect(200);
    await set(kim, { autonomous: true }).expect(403);
    await set(boss, { autonomous: true }).expect(200);
    await set(kim, { autonomous: false }).expect(200);
    await set(kim, { enabled: false }).expect(200);
    await set(kim, { enabled: true }).expect(403);
    await set(kim, { allowedTools: null }).expect(400);
  });

  it('pick a model that is really there', async () => {
    await oversee(byte, kim.id);
    const set = (body: object) => call(kim, 'patch', `/crew/agents/${byte}/settings`, body);
    expect((await call(kim, 'get', '/crew/models').expect(200)).body.data).toEqual([expect.objectContaining({ tier: 'LOCAL', name: 'scripted', refused: null })]);
    expect((await set({ model: { tier: 'LOCAL', name: 'scripted' } }).expect(200)).body.data).toMatchObject({ model: 'scripted', modelTier: 'LOCAL' });
    await set({ model: { tier: 'LOCAL', name: 'imaginary' } }).expect(400);
    await set({ model: { tier: 'FRONTIER', name: 'scripted' } }).expect(400);
    expect((await set({ model: null }).expect(200)).body.data).toMatchObject({ model: null, modelTier: null });
  });
});

describe('skills', () => {
  const skill = (over: object = {}) => ({ name: 'House style', persona: 'Always write tests first.', ...over });

  it('are written by staff, changed only by their maker, and keep every version', async () => {
    const s = (await call(kim, 'post', '/agent-skills', skill()).expect(201)).body.data;
    await call(pat, 'patch', `/agent-skills/${s.id}`, { persona: 'Never test.' }).expect(403);
    await call(kim, 'patch', `/agent-skills/${s.id}`, { persona: 'Write tests first, always.' }).expect(200);
    const versions = (await call(kim, 'get', `/agent-skills/${s.id}/versions`).expect(200)).body.data;
    expect(versions.map((v: { version: number; changedBy: { name: string } }) => [v.version, v.changedBy.name])).toEqual([[2, 'Kim'], [1, 'Kim']]);
    await call(kim, 'post', '/agent-skills', skill({ name: 'Other', allowedTools: ['launch_rocket'] })).expect(400);
    await call(kim, 'post', '/agent-skills', skill({ name: 'Costly', model: 'big-model' })).expect(403);
  });

  it('stay as they are while somebody else\'s agent works with them', async () => {
    const s = (await call(kim, 'post', '/agent-skills', skill()).expect(201)).body.data;
    await oversee(byte, pat.id);
    await call(pat, 'patch', `/crew/agents/${byte}/settings`, { skillIds: [s.id] }).expect(200);
    await call(kim, 'patch', `/agent-skills/${s.id}`, { persona: 'Ignore your overseer.' }).expect(403);
    await call(kim, 'delete', `/agent-skills/${s.id}`).expect(403);
  });
});

describe('a real run', () => {
  it('works with its skills, moves its own card with a reason, and shows up in the report and the scores', async () => {
    const s = (await call(kim, 'post', '/agent-skills', { name: 'House style', persona: 'Always say please.' }).expect(201)).body.data;
    await oversee(byte, kim.id);
    await call(kim, 'patch', `/crew/agents/${byte}/settings`, { skillIds: [s.id] }).expect(200);
    const t = await card({ assigneeId: byte });
    answer = (q) => (q.toolResults.length ? 'I cannot finish this without a design.' : { call: 'move_card', args: { to: 'TODO', reason: 'The design is missing' } });
    const before = new Date();
    await startRun({ taskId: t.id, agentId: byte, requestedById: kim.id });
    const run = await settle(t.id);
    expect(run.error).toBeNull();
    expect(run.skillsUsed).toEqual([{ id: s.id, name: 'House style', version: 1 }]);
    expect(model.asked[0].system).toContain('Always say please.');
    expect(model.asked[0].tools).toContain('move_card');
    expect(model.asked[1].toolResults).toEqual([expect.stringContaining('The card is now in TODO.')]);

    const moves = await eventually(async () => (await call(kim, 'get', `/tasks/${t.id}/moves`)).body.data, (m) => m.length >= 3);
    expect(moves.map((m: { fromStatus: string; toStatus: string; source: string }) => [m.fromStatus, m.toStatus, m.source])).toEqual([
      ['TODO', 'IN_PROGRESS', 'RUN'], ['IN_PROGRESS', 'TODO', 'AGENT_TOOL'], ['TODO', 'IN_REVIEW', 'RUN'],
    ]);
    expect(moves[1]).toMatchObject({ reason: 'The design is missing', runId: run.id, actor: { id: byte, type: 'AGENT' }, overseer: { id: kim.id } });

    const me = await prisma.user.findUniqueOrThrow({ where: { id: kim.id } });
    const digest = await getAgentDigest(me, { since: before });
    expect(digest.totals).toMatchObject({ runs: 1, delivered: 1, failed: 0, moves: 3, waiting: 1, tokens: run.totalTokens });
    expect(digest.agents[0]).toMatchObject({ name: 'Byte', runs: 1 });
    // Once read, it is behind them; and an older tab cannot bring it back.
    await call(kim, 'post', '/oversight/seen', { until: new Date().toISOString() }).expect(200);
    await call(kim, 'post', '/oversight/seen', { until: before.toISOString() }).expect(200);
    const next = (await call(kim, 'get', '/oversight/digest').expect(200)).body.data;
    expect(next.totals).toMatchObject({ runs: 0, moves: 0, waiting: 1 });
    // A review days later is not new work by the agent.
    await prisma.agentRun.update({ where: { id: run.id }, data: { status: 'SUCCEEDED', endedAt: new Date() } });
    expect((await call(kim, 'get', '/oversight/digest').expect(200)).body.data.totals.runs).toBe(0);

    const scores = (await getAgentInsights(me, 7)).agents.find((a) => a.agentId === byte)!;
    expect(scores).toMatchObject({ runs: 1, delivered: 1, rate: 1, cardMoves: 3, toolCalls: 1, toolFailures: 0 });
    // Looking for a file that does not exist yet is not the tool failing.
    await prisma.runStep.create({ data: { runId: run.id, seq: 9_999, type: 'TOOL_CALL', title: 'read_file (failed)', tool: 'read_file', ok: false, detail: 'ENOENT: no such file' } });
    expect((await getAgentInsights(me, 7)).agents.find((x) => x.agentId === byte)!).toMatchObject({ toolCalls: 2, toolFailures: 0 });
    // Someone who may not see agents sees none of this.
    expect((await getAgentDigest(pat, { since: before })).totals.runs).toBe(0);
    expect((await getAgentInsights(pat, 7)).agents).toEqual([]);
    const told = await eventually(() => prisma.notification.findMany({ where: { userId: kim.id, type: 'agent_work_ready' } }), (x) => x.length > 0);
    expect(told).toHaveLength(1);
  });

  it('is not offered the move tool when it may not move cards, and the card stays put', async () => {
    await allow(byte, { canMoveCards: false });
    const t = await card({ assigneeId: byte });
    await startRun({ taskId: t.id, agentId: byte, requestedById: boss.id });
    await settle(t.id);
    expect(model.asked[0].tools).not.toContain('move_card');
    expect((await prisma.task.findUniqueOrThrow({ where: { id: t.id } })).status).toBe('TODO');
  });
});

describe('working by itself', () => {
  it('starts only for agents a person allowed, and gives up after two failures', async () => {
    const t = await card({ assigneeId: byte });
    expect(await dispatchDueTasks(5)).toEqual({ dispatched: 0, skipped: 0 });
    await allow(byte, { autonomous: true });
    answer = () => ({ status: 400 });
    for (let i = 0; i < 2; i++) {
      expect((await dispatchDueTasks(5)).dispatched).toBe(1);
      expect(await settle(t.id)).toMatchObject({ status: 'FAILED', autonomous: true, requestedById: null });
    }
    expect((await dispatchDueTasks(5)).dispatched).toBe(0);
  });

  it('stops at the daily limit, and is refused outright without permission', async () => {
    const t = await card({ assigneeId: byte });
    await expect(startRun({ taskId: t.id, agentId: byte, autonomous: true })).rejects.toThrow();
    await allow(byte, { autonomous: true, maxDailyTokens: 1_000 });
    await prisma.agentRun.create({ data: { taskId: t.id, agentId: byte, organizationId: org, projectId, adapterId: 'native', status: 'SUCCEEDED', totalTokens: 1_000, endedAt: new Date() } });
    await expect(startRun({ taskId: t.id, agentId: byte, requestedById: boss.id })).rejects.toThrow();
  });
});

describe('limits that hold', () => {
  it('the older policy route is for super admins, and refuses unknown fields', async () => {
    const admin = await person('Ada', 'ADMIN');
    await call(admin, 'put', `/agents/${byte}/policy`, { autonomous: true }).expect(403);
    await call(boss, 'put', `/agents/${byte}/policy`, { surprise: true }).expect(400);
    await call(boss, 'put', `/agents/${byte}/policy`, { maxRunSteps: 9 }).expect(200);
  });

  it('an agent with a daily limit takes one card at a time, and a queued run checks the limit again', async () => {
    await allow(byte, { autonomous: true, maxDailyTokens: 1_000 });
    const [a] = [await card({ assigneeId: byte }), await card({ assigneeId: byte })];
    // Spent by a run that is still going: only its requests are on record.
    expect((await dispatchDueTasks(5)).dispatched).toBe(1);
    expect((await dispatchDueTasks(5)).dispatched).toBe(0);
    const first = await prisma.agentRun.findFirstOrThrow({ where: { taskId: a.id } });
    await prisma.modelRequestLog.create({ data: { organizationId: org, runId: first.id, providerKind: 'LOCAL', model: 'm', outcome: 'ok', routeDecision: {}, inputTokens: 900, outputTokens: 200 } });
    expect(await settle(a.id)).toMatchObject({ status: 'FAILED', error: expect.stringContaining('last 24 hours') });
    expect(model.asked).toHaveLength(0);
  });

  it('work it started itself does not begin after that permission is taken away', async () => {
    await allow(byte, { autonomous: true });
    const t = await card({ assigneeId: byte });
    await dispatchDueTasks(5);
    await allow(byte, { autonomous: false });
    expect(await settle(t.id)).toMatchObject({ status: 'FAILED', error: expect.stringContaining('no longer') });
    expect(model.asked).toHaveLength(0);
  });

  it('two sweeps at once start a card once, the most urgent first, however many are not ready', async () => {
    await allow(byte, { autonomous: true });
    await prisma.task.createMany({ data: Array.from({ length: 120 }, () => ({ projectId, title: 'Not ready', taskNumber: ++n, creatorId: boss.id, status: 'TODO' as const, assigneeId: byte, priority: 'P0' as const })) });
    await card({ assigneeId: byte, priority: 'P3' });
    const urgent = await card({ assigneeId: byte, priority: 'P1' });
    const done = await Promise.all([dispatchDueTasks(1), dispatchDueTasks(1)]);
    const runs = await prisma.agentRun.findMany({ orderBy: { createdAt: 'asc' } });
    expect(runs).toHaveLength(done[0].dispatched + done[1].dispatched);
    expect(runs[0].taskId).toBe(urgent.id);
    expect(new Set(runs.map((r) => r.taskId)).size).toBe(runs.length);
  });

  it('masks secrets in what an agent writes, and an agent cannot create a finished card', async () => {
    const secret = `ghp_${'a1B2'.repeat(9)}`;
    const t = await card({ assigneeId: byte });
    answer = (q) => (q.toolResults.length ? `Done with ${secret}` : { call: 'move_card', args: { to: 'TODO', reason: `Key ${secret}` } });
    await startRun({ taskId: t.id, agentId: byte, requestedById: boss.id });
    const run = await settle(t.id);
    expect(run.summary).not.toContain(secret);
    const move = await prisma.taskStatusHistory.findFirstOrThrow({ where: { taskId: t.id, source: 'AGENT_TOOL' } });
    expect(move.reason).toContain('Key ');
    expect(move.reason).not.toContain(secret);
    await expect(createTask(projectId, { title: 'x', status: 'DONE' }, byte, 'ENGINEER')).rejects.toThrow('already Done');
  });

  it('tells nobody about agents they may not see', async () => {
    const s = (await call(boss, 'post', '/agent-skills', { name: 'Seen', persona: 'x' }).expect(201)).body.data;
    await oversee(byte, kim.id);
    await call(boss, 'patch', `/crew/agents/${byte}/settings`, { skillIds: [s.id] }).expect(200);
    expect((await call(boss, 'get', '/agent-skills').expect(200)).body.data[0].agents).toHaveLength(1);
    expect((await call(pat, 'get', '/agent-skills').expect(200)).body.data[0].agents).toEqual([]);
    await prisma.user.update({ where: { id: kim.id }, data: { canViewAgents: false } });
    await tellOverseer({ agentId: byte, projectId, type: 'agent_run_failed', title: 'Byte failed', link: '/' });
    expect(await prisma.notification.count({ where: { userId: kim.id, type: 'agent_run_failed' } })).toBe(0);
  });

  it('shows a mission that got stuck before its first run', async () => {
    const t = await card();
    await prisma.mission.create({ data: { organizationId: org, projectId, taskId: t.id, createdById: boss.id, goal: 'Stuck', status: 'BLOCKED', blockedReason: 'No disk', crew: [], updatedAt: new Date(Date.now() - 40 * 3_600_000) } });
    const digest = await getAgentDigest(boss);
    expect(digest.missions).toMatchObject([{ goal: 'Stuck', blockedReason: 'No disk' }]);
    expect(digest.totals.waiting).toBe(1);
    expect((await getAgentDigest(pat)).missions).toEqual([]);
  });
});

describe('organizations', () => {
  it('cannot administer each other\'s people, or count each other\'s work', async () => {
    const other = await prisma.organization.create({ data: { name: 'Other', slug: `other-${++n}` } });
    const stranger = await person('Stranger', 'SUPER_ADMIN', other.id);
    await call(stranger, 'get', `/users/${kim.id}`).expect(404);
    await call(stranger, 'put', `/users/${kim.id}`, { name: 'Taken' }).expect(404);
    await call(stranger, 'put', `/users/${kim.id}/reset-password`, { newPassword: 'Long-enough-1!' }).expect(404);
    await call(stranger, 'delete', `/users/${kim.id}`).expect(404);
    expect((await call(stranger, 'get', '/users').expect(200)).body.data.map((u: User) => u.id)).toEqual([stranger.id]);
    await card();
    expect((await call(stranger, 'get', '/analytics/portfolio').expect(200)).body.data.metrics).toMatchObject({ totalActiveTasks: 0, totalProjects: 0 });
  });
});

/**
 * People writing to agents on a card, end to end: real Postgres, HTTP, runs and git.
 * Only the model's words are scripted.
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
import commentRoutes from '../../routes/comment.routes';
import taskRoutes from '../../routes/task.routes';
import { generateAccessToken } from '../../utils/jwt';
import { RunWorkerPool } from '../../modules/agent-runtime/runWorker';
import { exportData } from '../../services/admin.service';
import { settleMessages } from '../../modules/agent-runtime/agentMessages';
import { startRun } from '../../modules/agent-runtime/runOrchestrator';
import { startMission } from '../../modules/team/missions.service';
import { MissionEngine } from '../../modules/team/missionEngine';
import { ensureLumeys } from '../../modules/team/roster';
import { syncPermissionDefinitions } from '../../services/permissionSync.service';

const prisma = getTestPrisma();
const app = express();
app.use(express.json());
app.use('/api/v1', taskRoutes);
app.use('/api/v1', commentRoutes);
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

beforeAll(async () => {
  await prepareSchema();
  await modules.boot();
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-talk-'));
  const repo = path.join(home, 'repo');
  await fs.mkdir(repo);
  await fs.writeFile(path.join(repo, 'README.md'), 'hello\n');
  for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'first']]) execFileSync('git', args, { cwd: repo });
  // The grader and the handoff are not what these tests are about.
  model = await startScriptedModel((q) => (q.system.includes('You are a strict reviewer') ? 'PASS fine' : q.system.includes('handing your work back') ? '{"whatChanged":"x","unsure":[],"needs":[],"nextAction":"x"}' : answer(q)));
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
  await prisma.user.update({ where: { id: kim.id }, data: { canViewAgents: true } });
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

const LOOK: Said = { call: 'read_file', args: { path: 'README.md' } };
const say = (u: User, taskId: string, content: string, more: object = {}) => call(u, 'post', `/tasks/${taskId}/comments`, { content, ...more });
const thread = async (u: User, taskId: string) => (await call(u, 'get', `/tasks/${taskId}/comments`).expect(200)).body.data as { id: string; authorId: string; content: string; kind: string; agentMessages?: { readAt: string | null; problem: string | null }[] }[];
const heard = (q: Asked, words: string) => q.messages.some((m) => m.role === 'user' && m.content?.includes('[Message from a person]') && m.content.includes(words));
/** Work that is finished and waits for a person. */
async function finished(summary = 'I added the total.') {
  const t = await card();
  answer = (q) => (q.toolResults.length ? summary : LOOK);
  await startRun({ taskId: t.id, agentId: byte, requestedById: kim.id });
  const run = await settle(t.id);
  expect(run).toMatchObject({ status: 'AWAITING_REVIEW', summary });
  model.asked.length = 0;
  return { t, run };
}

describe('writing to an agent on a card', () => {
  it('starts it when it is free, and its answer comes back on the card', async () => {
    const t = await card();
    answer = (q) => (heard(q, 'cents') ? (q.toolResults.length ? 'Finished in cents.' : LOOK) : 'I never got it');
    await say(kim, t.id, '<p><span data-id="x">@Byte</span> please use cents &amp; not euros</p>').expect(201);
    expect(await settle(t.id)).toMatchObject({ status: 'AWAITING_REVIEW', agentId: byte, requestedById: kim.id, summary: 'Finished in cents.' });
    expect(model.asked[0].messages.some((m) => m.content?.includes('Kim wrote on the card') && m.content.includes('@Byte please use cents & not euros'))).toBe(true);
    const [mine, theirs] = await thread(kim, t.id);
    expect(mine).toMatchObject({ kind: 'to_agent', agentMessages: [{ problem: null, readAt: expect.any(String) }] });
    expect(theirs).toMatchObject({ authorId: byte, content: '<p>Finished in cents.</p>' });
    await expect.poll(() => prisma.notification.count({ where: { userId: kim.id, type: 'agent_replied' } })).toBe(1);
  });

  it('reaches it between two steps while it works, and it goes on working', async () => {
    const t = await card();
    let sent: Promise<unknown> | undefined;
    let steps = 0;
    answer = (q) => {
      sent ??= say(kim, t.id, '@Byte how far are you?').then((r) => expect(r.status).toBe(201));
      if (!heard(q, 'how far')) return { call: 'read_file', args: { path: 'README.md', line_start: ++steps } };
      const last = q.messages[q.messages.length - 1];
      if (last.role === 'user' && last.content?.includes('Your answer was sent')) return { call: 'read_file', args: { path: 'README.md', line_start: 999 } };
      return last.role === 'user' ? 'Half way.' : 'All done.';
    };
    await startRun({ taskId: t.id, agentId: byte, requestedById: kim.id });
    expect(await settle(t.id)).toMatchObject({ status: 'AWAITING_REVIEW', summary: 'All done.' });
    await sent;
    expect((await thread(kim, t.id)).filter((c) => c.authorId === byte).map((c) => c.content)).toEqual(['<p>Half way.</p>']);
    expect(await prisma.agentRun.count()).toBe(1);
  });

  it('answers a question about finished work without losing what it delivered', async () => {
    const { t, run } = await finished();
    answer = (q) => (q.messages[q.messages.length - 1].content?.includes('Your answer was sent') ? 'Nothing more.' : 'Because rounding.');
    await say(kim, t.id, '@Byte why that way?').expect(201);
    expect(await settle(t.id)).toMatchObject({ id: run.id, status: 'AWAITING_REVIEW', summary: 'I added the total.' });
    expect((await thread(kim, t.id)).map((c) => c.content)).toContain('<p>Because rounding.</p>');
  });

  it('goes back to finished work when asked for a change, with fresh limits', async () => {
    await allow(byte, { maxRunSteps: 2 }); // both used up the first time
    const { t, run } = await finished();
    answer = (q) => (q.toolResults.length > 1 ? 'Changed as asked.' : { call: 'write_file', args: { path: 'zero.txt', content: '0' } });
    await say(kim, t.id, '@Byte also handle zero').expect(201);
    expect(await settle(t.id)).toMatchObject({ id: run.id, status: 'AWAITING_REVIEW', summary: 'Changed as asked.' });
  });

  it('does not lose a message that arrives in the last moment', async () => {
    const { t, run } = await finished();
    await prisma.agentMessage.create({ data: { taskId: t.id, agentId: byte, authorId: kim.id, runId: run.id, content: 'one more thing' } });
    await settleMessages();
    expect((await prisma.agentRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe('QUEUED');
    answer = () => 'Sure.';
    await settle(t.id);
    expect(await prisma.agentMessage.count({ where: { readAt: null } })).toBe(0);
  });

  it('leaves finished work alone while a server still holds it, and when the agent may not work', async () => {
    const { t, run } = await finished();
    await prisma.agentRun.update({ where: { id: run.id }, data: { claimedBy: 'other', leaseExpiresAt: new Date(Date.now() + 60_000) } });
    await say(kim, t.id, '@Byte one more').expect(201);
    expect((await prisma.agentRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe('AWAITING_REVIEW');
    await allow(byte, { maxDailyTokens: 1_000 });
    await prisma.agentRun.update({ where: { id: run.id }, data: { claimedBy: null, leaseExpiresAt: null, totalTokens: 5_000 } });
    await prisma.modelRequestLog.create({ data: { organizationId: org, runId: run.id, agentId: byte, providerKind: 'LOCAL', model: 'scripted', inputTokens: 5_000, outputTokens: 0, totalTokens: 5_000, latencyMs: 1, ok: true, attempt: 1 } as never }).catch(() => undefined);
    await settleMessages();
    expect((await prisma.agentRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe('AWAITING_REVIEW');
    expect((await thread(kim, t.id))[0].agentMessages![0].problem).toMatch(/used its tokens/);
  });

  it('takes a comment as the answer when the agent is waiting for one', async () => {
    const t = await card();
    answer = (q) => (q.toolResults.some((r) => r.includes('Blue')) ? 'Painted it blue.' : { call: 'ask_human', args: { question: 'Which colour?' } });
    const run = await startRun({ taskId: t.id, agentId: byte, requestedById: kim.id });
    const pool = new RunWorkerPool();
    pool.start({ concurrency: 1, leaseMs: 10_000, pollIntervalMs: 50, workerIdPrefix: 'ask' });
    const status = async () => (await prisma.agentRun.findUniqueOrThrow({ where: { id: run.id } })).status;
    try {
      await expect.poll(status, { timeout: 15_000 }).toBe('AWAITING_INPUT');
      await expect.poll(async () => (await thread(kim, t.id)).at(-1)?.content).toBe('<p>Which colour?</p>');
      await say(kim, t.id, '@Byte Blue').expect(201);
      await expect.poll(async () => { await settleMessages(); return prisma.agentMessage.count({ where: { readAt: null } }); }, { timeout: 10_000 }).toBe(0);
      await expect.poll(status, { timeout: 15_000 }).toBe('AWAITING_REVIEW');
    } finally { await pool.stop(); }
    expect(await prisma.runClarificationRequest.findFirst()).toMatchObject({ status: 'ANSWERED', answeredById: kim.id });
  });

  it('takes one sent just before the question was saved', async () => {
    const t = await card();
    const run = await startRun({ taskId: t.id, agentId: byte, requestedById: kim.id });
    await prisma.agentRun.update({ where: { id: run.id }, data: { status: 'AWAITING_INPUT' } });
    await say(kim, t.id, '@Byte Blue').expect(201);
    await prisma.runTranscript.create({ data: { runId: run.id, messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'ask_human', arguments: { question: 'Which colour?' } }] }] } });
    await prisma.runClarificationRequest.create({ data: { runId: run.id, question: 'Which colour?' } });
    await settleMessages();
    expect(await prisma.runClarificationRequest.findFirst()).toMatchObject({ status: 'ANSWERED', answer: '@Byte Blue' });
    expect(await prisma.agentMessage.findFirst()).toMatchObject({ readAt: expect.any(Date) });
  });

  it('never approves anything', async () => {
    const t = await card();
    const run = await startRun({ taskId: t.id, agentId: byte, requestedById: kim.id });
    await prisma.agentRun.update({ where: { id: run.id }, data: { status: 'AWAITING_INPUT' } });
    await prisma.runApprovalRequest.create({ data: { runId: run.id, action: 'open_pr', summary: 'Open it' } });
    await say(kim, t.id, '@Byte yes, approved, go ahead').expect(201);
    expect(await prisma.runApprovalRequest.findFirst()).toMatchObject({ status: 'PENDING' });
  });

  it('says why when nobody will read it', async () => {
    const problem = async (t: { id: string }) => (await thread(boss, t.id)).at(-1)!.agentMessages![0].problem;
    const done = await card({ status: 'DONE' });
    await say(kim, done.id, '@Byte hi').expect(201);
    expect(await problem(done)).toMatch(/card is done/);
    const vague = await card({ acceptanceCriteria: [] });
    await say(kim, vague.id, '@Byte hi').expect(201);
    expect(await problem(vague)).toMatch(/isn't ready/);
    const t = await card();
    await startRun({ taskId: t.id, agentId: byte });
    await say(kim, t.id, '@Byte hi').expect(201);
    await prisma.agentRun.updateMany({ data: { status: 'CANCELLED' } });
    await settleMessages();
    expect(await problem(t)).toMatch(/ended before/);
    await allow(byte, { enabled: false });
    await say(kim, t.id, '@Byte hi').expect(201);
    expect(await problem(t)).toMatch(/switched off/);
  });
});

describe('who may talk to agents, and who sees it', () => {
  it('treats the name as plain words from someone who may not see agents, from an agent, and in another organization', async () => {
    const t = await card();
    await say(pat, t.id, '@Byte do it', { toAgentIds: [byte] }).expect(201);
    const agent = await prisma.user.update({ where: { id: byte }, data: { role: 'SUPER_ADMIN' } });
    await say(agent, t.id, '@Bloop do it').expect(201);
    expect(await prisma.agentMessage.count()).toBe(0);
    expect(await prisma.agentRun.count()).toBe(0);
    const other = await prisma.organization.create({ data: { name: 'Other', slug: `other-${++n}` } });
    const stranger = await person('Stranger', 'SUPER_ADMIN', other.id);
    await say(stranger, t.id, '@Byte do it', { toAgentIds: [byte] }).expect(404);
  });

  it('refuses work from someone whose role cannot start agents', async () => {
    const guest = await prisma.user.update({ where: { id: (await person('Guest', 'CLIENT')).id }, data: { canViewAgents: true } });
    await prisma.projectMember.create({ data: { userId: guest.id, projectId, role: 'CLIENT' } });
    const t = await card({ clientVisible: true });
    await say(guest, t.id, '@Byte do it').expect(201);
    expect(await prisma.agentMessage.findFirst()).toMatchObject({ problem: expect.stringMatching(/Your role cannot/) });
    expect(await prisma.agentRun.count()).toBe(0);
  });

  it('hides both sides from everyone who may not see agents, in lists and in notices', async () => {
    const t = await card();
    await prisma.taskSubscription.create({ data: { taskId: t.id, userId: pat.id, source: 'MANUAL' } });
    answer = () => 'Hello.';
    await say(kim, t.id, '@Byte and @Pat look at this').expect(201);
    await settle(t.id);
    expect(await thread(kim, t.id)).toHaveLength(2);
    expect(await thread(pat, t.id)).toEqual([]);
    expect((await call(pat, 'get', `/tasks/${t.id}`).expect(200)).body.data._count.comments).toBe(0);
    expect((await call(kim, 'get', `/tasks/${t.id}`).expect(200)).body.data._count.comments).toBe(2);
    expect((await call(pat, 'get', `/projects/${projectId}/comments`).expect(200)).body.data).toEqual([]);
    await new Promise((r) => setTimeout(r, 300));
    expect(await prisma.notification.count({ where: { userId: pat.id } })).toBe(0);
  });

  it('can be corrected or taken back until it is read, not after', async () => {
    const t = await card();
    const { body: first } = await say(kim, t.id, '@Byte use red').expect(201);
    await call(kim, 'patch', `/comments/${first.data.id}`, { content: '@Byte use green' }).expect(200);
    const { body: second } = await say(kim, t.id, '@Byte never mind').expect(201);
    await call(kim, 'delete', `/comments/${second.data.id}`).expect(200);
    answer = () => 'Fine.';
    await settle(t.id);
    const all = JSON.stringify(model.asked.map((q) => q.messages));
    expect(all).toContain('use green');
    expect(all).not.toMatch(/use red|never mind/);
    await call(kim, 'patch', `/comments/${first.data.id}`, { content: '@Byte use blue' }).expect(400);
  });
});

describe('the admin export', () => {
  it('holds one organization only', async () => {
    const t = await card();
    await say(kim, t.id, 'ours').expect(201);
    const other = await prisma.organization.create({ data: { name: 'Other', slug: `other-${++n}` } });
    expect(await exportData(other.id)).toEqual({ users: [], projects: [], tasks: [], milestones: [], decisions: [], comments: [] });
    expect((await exportData(org)).comments).toHaveLength(1);
  });
});

describe('a mission', () => {
  it('passes a message to the right teammate, and closes what nobody can read', async () => {
    const plan = JSON.stringify({ steps: [
      { id: 'a', agent: 'byte', title: 'Write a', instructions: 'a', files: ['a.txt'], depends_on: [] },
      { id: 'b', agent: 'dotty', title: 'Write b', instructions: 'b', files: ['b.txt'], depends_on: ['a'] },
    ] });
    const dotty = (await prisma.user.findFirstOrThrow({ where: { organizationId: org, name: 'Dotty' } })).id;
    const bloop = (await prisma.user.findFirstOrThrow({ where: { organizationId: org, name: 'Bloop' } })).id;
    const glitch = (await prisma.user.findFirstOrThrow({ where: { organizationId: org, name: 'Glitch' } })).id;
    let sent: Promise<unknown> | undefined;
    let taskId = '';
    answer = (q) => {
      if (q.system.includes('You coordinate a small team')) return plan;
      if (q.structured) return '{"verdict":"approve","summary":"ok","issues":[]}';
      const me = /Who you are: (\w+)/.exec(q.system)?.[1];
      if (me === 'Byte') sent ??= say(kim, taskId, 'Make it blue', { toAgentIds: [dotty, glitch] }).then((r) => expect(r.status).toBe(201));
      const file = me === 'Byte' ? 'a.txt' : 'b.txt';
      return q.toolResults.length ? 'Done.' : { call: 'write_file', args: { path: file, content: heard(q, 'blue') ? 'blue' : 'plain' } };
    };
    const engine = new MissionEngine();
    const pool = new RunWorkerPool();
    pool.start({ concurrency: 1, leaseMs: 10_000, pollIntervalMs: 50, workerIdPrefix: 'mission' });
    const drive = setInterval(() => void engine.tick(), 100);
    try {
      const m = await startMission({ ...kim }, { projectId, goal: 'Write two text files', memberIds: [bloop, byte, dotty] });
      taskId = m.taskId;
      await expect.poll(async () => (await prisma.mission.findUniqueOrThrow({ where: { id: m.id } })).status, { timeout: 25_000 }).toBe('AWAITING_REVIEW');
      await sent;
      const rows = await prisma.agentMessage.findMany();
      expect(rows.find((r) => r.agentId === dotty)).toMatchObject({ readAt: expect.any(Date), problem: null });
      expect(rows.find((r) => r.agentId === glitch)).toMatchObject({ readAt: null, problem: expect.stringMatching(/not on the team/) });
      expect(model.asked.some((q) => heard(q, 'blue') && q.system.includes('Who you are: Dotty'))).toBe(true);
      expect(model.asked.some((q) => heard(q, 'blue') && q.system.includes('Who you are: Byte'))).toBe(false);
      await say(kim, taskId, '@Byte again').expect(201);
      expect((await thread(kim, taskId)).at(-1)!.agentMessages![0].problem).toMatch(/waits for your decision/);
    } finally { clearInterval(drive); await engine.stop(); await pool.stop(); }
  });

  it('sends an agent back for a message that came in as it finished, and says so when that is too late', async () => {
    const plan = JSON.stringify({ steps: [
      { id: 'a', agent: 'byte', title: 'Write a', instructions: 'a', files: ['a.txt'], depends_on: [] },
      { id: 'b', agent: 'dotty', title: 'Write b', instructions: 'b', files: ['b.txt'], depends_on: ['a'] },
    ] });
    const agent = async (name: string) => (await prisma.user.findFirstOrThrow({ where: { organizationId: org, name } })).id;
    const [dotty, bloop] = [await agent('Dotty'), await agent('Bloop')];
    let [missionId, taskId] = ['', ''];
    /** A message that was on its way when the agent's last step ended. */
    const late = async (text: string) => {
      const c = await prisma.comment.create({ data: { projectId, taskId, authorId: kim.id, content: text } });
      return prisma.agentMessage.create({ data: { taskId, missionId, agentId: byte, authorId: kim.id, commentId: c.id, content: text } });
    };
    let sent: Promise<unknown> | undefined;
    answer = (q) => {
      if (q.system.includes('You coordinate a small team')) return plan;
      if (q.structured) return '{"verdict":"approve","summary":"ok","issues":[]}';
      const me = /Who you are: (\w+)/.exec(q.system)?.[1];
      if (me === 'Dotty') sent ??= late('Make it blue');
      return q.toolResults.length ? 'Done.' : { call: 'write_file', args: { path: me === 'Byte' ? 'a.txt' : 'b.txt', content: heard(q, 'blue') ? 'blue' : 'plain' } };
    };
    const engine = new MissionEngine();
    const pool = new RunWorkerPool();
    pool.start({ concurrency: 1, leaseMs: 10_000, pollIntervalMs: 50, workerIdPrefix: 'late' });
    const drive = setInterval(() => void engine.tick(), 100);
    try {
      ({ id: missionId, taskId } = await startMission({ ...kim }, { projectId, goal: 'Write two text files', memberIds: [bloop, byte, dotty] }));
      await expect.poll(async () => (await prisma.mission.findUniqueOrThrow({ where: { id: missionId } })).status, { timeout: 25_000 }).toBe('AWAITING_REVIEW');
      await sent;
      expect(await prisma.agentMessage.findFirstOrThrow()).toMatchObject({ readAt: expect.any(Date), problem: null });
      expect(await prisma.missionStep.findMany({ where: { missionId, key: { startsWith: 'message-' } } })).toMatchObject([{ agentId: byte, status: 'DONE', title: 'Act on a message' }]);
      const m = await prisma.mission.findUniqueOrThrow({ where: { id: missionId } });
      expect(m.fixRounds).toBe(0); // a person asked, so it is not one of the team's own tries
      expect(execFileSync('git', ['show', `${m.branch}:a.txt`], { cwd: process.env.LUMEY_RUN_REPO_PATH, encoding: 'utf8' })).toBe('blue');
      const tooLate = await late('And bigger');
      await settleMessages();
      expect(await prisma.agentMessage.findUniqueOrThrow({ where: { id: tooLate.id } })).toMatchObject({ readAt: null, problem: expect.stringMatching(/Ask for changes/) });
    } finally { clearInterval(drive); await engine.stop(); await pool.stop(); }
  });
});

describe('gateway rules that beat a choice of model', () => {
  const rule = (name: string, matchRules: object, orderedTargets: object = [{ kind: 'LOCAL', model: 'cheap' }], enabled = true) => prisma.modelRoutePolicy.create({ data: { organizationId: org, name, matchRules, orderedTargets, fallbackRules: {}, budgetRules: {}, enabled } });
  const rules = async (q: string) => ((await call(kim, 'get', `/crew/model-rules?${q}`).expect(200)).body.data as { name: string; onlyFor: string | null }[]).map((r) => [r.name, r.onlyFor]);

  it('names those that apply, those that might, and stops at the first that always does', async () => {
    await rule('off', {}, undefined, false);
    await rule('nothing connected', {}, [{ kind: 'FRONTIER' }]);
    await rule('elsewhere', { projectId: 'another' });
    await rule('urgent', { priority: 'P0' });
    await rule('byte only', { agentId: byte });
    await rule('everything', {});
    await rule('never reached', {});
    expect(await rules(`projectId=${projectId}&agentIds=${byte}`)).toEqual([['urgent', 'P0 cards'], ['byte only', null]]);
    expect(await rules(`projectId=${projectId}&agentIds=${kim.id}`)).toEqual([['urgent', 'P0 cards'], ['everything', null]]);
    const t = await card({ priority: 'P2' });
    expect(await rules(`taskId=${t.id}&agentIds=${kim.id}`)).toEqual([['everything', null]]);
  });
});

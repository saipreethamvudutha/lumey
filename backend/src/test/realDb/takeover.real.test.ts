/** A person takes a mission over, works on it, comments on lines, and hands it back. Real git, runs, HTTP and Postgres. */
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { MissionStatus, User, UserRole } from '@prisma/client';
import { disconnectTestPrisma, ensureTestOrg, getTestPrisma, prepareSchema, resetDb } from './harness';
import { startScriptedModel, type Asked, type Said } from './scriptedModel';
import { ConfigEntitlements, ModuleRegistry } from '../../kernel';
import { errorHandler } from '../../middleware/errorHandler';
import { agentRuntimeModule } from '../../modules/agent-runtime';
import { teamModule } from '../../modules/team';
import { RunWorkerPool } from '../../modules/agent-runtime/runWorker';
import { missionEngine } from '../../modules/team/missionEngine';
import { ensureLumeys } from '../../modules/team/roster';
import type { MissionWorkspace } from '../../modules/team/missionWorkspace';
import { syncPermissionDefinitions } from '../../services/permissionSync.service';
import { generateAccessToken } from '../../utils/jwt';

const prisma = getTestPrisma();
const app = express();
app.use(express.json());
const modules = new ModuleRegistry(new ConfigEntitlements(undefined));
modules.register(agentRuntimeModule);
modules.register(teamModule);
modules.mount(app);
app.use(errorHandler);

let answer: (q: Asked) => Said;
let model: Awaited<ReturnType<typeof startScriptedModel>>;
let pool: RunWorkerPool;
let drive: NodeJS.Timeout;
let home: string;
let boss: User;
let kim: User;
let projectId: string;
let n = 0;

const who = (q: Asked) => /Who you are: (\w+)/.exec(q.system)?.[1] ?? '';
const isPlan = (q: Asked) => q.system.includes('You coordinate a small team');
const isReview = (q: Asked) => q.system.includes('reviewing work done by your teammates');
const write = (file: string, content: string): Said => ({ call: 'write_file', args: { path: file, content } });
const SUM = 'exports.sum = (a, b) => a + b;\n';
const TEST = "const { test } = require('node:test');\nconst assert = require('node:assert');\nconst { sum } = require('./sum');\ntest('adds', () => assert.strictEqual(sum(2, 3), 5));\n";
const PLAN = JSON.stringify({ steps: [
  { id: 'a', agent: 'byte', title: 'Write sum', instructions: 'Create sum.js', files: ['sum.js'], depends_on: [] },
  { id: 'b', agent: 'dotty', title: 'Test sum', instructions: 'Create sum.test.js', files: ['sum.test.js'], depends_on: ['a'] },
] });
function goodTeam(q: Asked): Said {
  if (isPlan(q)) return PLAN;
  if (isReview(q)) return '{"verdict":"approve","summary":"Looks right.","issues":[]}';
  if (q.toolResults.length) return 'Done.';
  return who(q) === 'Byte' ? write('sum.js', SUM) : write('sum.test.js', TEST);
}

const person = (name: string, role: UserRole, organizationId: string) => prisma.user.create({ data: { email: `${name}${++n}@example.com`, name, passwordHash: 'x', role, organizationId } });
const call = (u: User, method: 'get' | 'post' | 'put' | 'patch' | 'delete', url: string, body?: object) =>
  request(app)[method](`/api/v1/missions${url}`).set({ Authorization: `Bearer ${generateAccessToken({ userId: u.id, role: u.role, tv: u.tokenVersion })}` }).send(body);
const load = (id: string) => prisma.mission.findUniqueOrThrow({ where: { id }, include: { steps: { orderBy: { position: 'asc' }, include: { agent: { select: { name: true } }, runs: true } }, events: { orderBy: { at: 'asc' } } } });
async function until(id: string, ...states: MissionStatus[]) {
  for (const end = Date.now() + 45_000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    const m = await load(id);
    if (states.includes(m.status)) return m;
    if (m.status === 'BLOCKED') throw new Error(`blocked: ${m.blockedReason}`);
  }
  const m = await load(id);
  throw new Error(`timed out in ${m.status}\n${m.events.map((e) => e.message).join('\n')}`);
}
const start = async () => (await call(kim, 'post', '', { projectId, goal: 'Add a sum function with tests' }).expect(201)).body.data.id as string;
const git = (m: { workspace: unknown }, ...args: string[]) => execFileSync('git', args, { cwd: (m.workspace as MissionWorkspace).repoPath, encoding: 'utf8' });
const save = (u: User, id: string, file: string, content: string | null, version: string | null = null) => call(u, 'put', `/${id}/file`, { path: file, content, version });
const read = async (id: string, file: string) => (await call(kim, 'get', `/${id}/file?path=${encodeURIComponent(file)}`).expect(200)).body.data as { content: string; version: string };

beforeAll(async () => {
  await prepareSchema();
  await modules.boot();
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-take-'));
  model = await startScriptedModel((q) => (q.system.includes('from its goal alone') ? '{"checks":[]}' : answer(q)));
  Object.assign(process.env, { LUMEY_DATA_DIR: home, LUMEY_LOCAL_MODEL: 'scripted', LUMEY_LOCAL_MODEL_URL: model.url });
  delete process.env.LUMEY_RUN_REPO_PATH;
});
beforeEach(async () => {
  await resetDb();
  model.asked.length = 0;
  answer = goodTeam;
  const org = await ensureTestOrg();
  await syncPermissionDefinitions();
  await ensureLumeys(org);
  [boss, kim] = [await person('Boss', 'SUPER_ADMIN', org), await person('Kim', 'ENGINEER', org)];
  projectId = (await prisma.project.create({ data: { organizationId: org, name: 'Calc', slug: `calc-${++n}`, category: 'PLATFORM', phase: 'DEVELOPMENT', members: { create: { userId: kim.id, role: 'ENGINEER' } } } })).id;
  pool = new RunWorkerPool();
  pool.start({ concurrency: 2, leaseMs: 10_000, pollIntervalMs: 50, workerIdPrefix: `k-${++n}` });
  drive = setInterval(() => void missionEngine.tick(), 100);
});
afterEach(async () => {
  clearInterval(drive);
  await missionEngine.stop();
  Object.assign(missionEngine, { stopping: false });
  await pool.stop();
});
afterAll(async () => {
  await model.close();
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  await disconnectTestPrisma();
});

describe('taking a mission over', () => {
  it('stops an agent in the middle of its work, keeps what it wrote, and lets it carry on from the person\'s version', async () => {
    let hung = false;
    answer = (q) => {
      if (isPlan(q) || isReview(q) || who(q) !== 'Byte') return goodTeam(q);
      if (q.task.includes('worked on it by hand')) return q.toolResults.length ? 'Finished what Kim began.' : { call: 'read_file', args: { path: 'sum.js' } };
      if (!q.toolResults.length) return write('sum.js', 'exports.sum = () => 0; // half done\n');
      hung = true;
      return 'HANG';
    };
    const id = await start();
    await expect.poll(() => hung, { timeout: 20_000 }).toBe(true);
    const { dir, notes } = (await call(kim, 'post', `/${id}/take-over`).expect(200)).body.data;
    expect(notes.join()).toContain('Byte was in the middle of "Write sum"');
    const m = await load(id);
    expect(m.status).toBe('TAKEN_OVER');
    expect(m.steps.flatMap((s) => s.runs).every((r) => ['SUCCEEDED', 'CANCELLED'].includes(r.status))).toBe(true);
    expect(await fs.readFile(path.join(dir, 'sum.js'), 'utf8')).toContain('half done');

    // In the browser and in their own editor, both count.
    const file = await read(id, 'sum.js');
    await save(kim, id, 'sum.js', SUM, file.version).expect(200);
    await fs.writeFile(path.join(dir, 'NOTES.md'), 'by hand\n');
    const { files } = (await call(kim, 'get', `/${id}/files`).expect(200)).body.data;
    expect(files.filter((f: { changed: boolean }) => f.changed).map((f: { path: string }) => f.path)).toEqual(['NOTES.md', 'sum.js']);
    await new Promise((r) => setTimeout(r, 500)); // the engine leaves it alone
    expect(await prisma.agentRun.count({ where: { status: { in: ['QUEUED', 'RUNNING'] } } })).toBe(0);

    await call(kim, 'post', `/${id}/hand-back`, { note: 'Keep my version, only finish the rest.' }).expect(200);
    const done = await until(id, 'AWAITING_REVIEW');
    const told = model.asked.find((q) => who(q) === 'Byte' && q.task.includes('worked on it by hand'))!;
    expect(told.task).toContain('Kim, a person in charge of this work, worked on it by hand and changed: NOTES.md, sum.js');
    expect(told.task).toContain('They ask: Keep my version, only finish the rest.');
    expect(git(done, 'show', `${done.branch}:sum.js`)).toBe(SUM);
    expect(git(done, 'log', '--format=%an <%ae>', done.branch!)).toContain(`Kim <${kim.id.slice(0, 8)}@people.lumey.local>`);
    expect(git(done, 'log', '--format=%ae', done.branch!)).not.toContain(kim.email);
    expect(done.takeover).toBeNull();
    await expect(fs.stat(dir)).rejects.toThrow();
    expect(await prisma.agentCorrection.findMany()).toMatchObject([{ source: 'handed_back', text: 'Keep my version, only finish the rest.', authorId: kim.id }]);
  });

  it('lets a person finish steps themselves, then tests and reviews the result again', async () => {
    const id = await start();
    const first = await until(id, 'AWAITING_REVIEW');
    const reviews = first.steps.filter((s) => s.kind === 'REVIEW').length;
    await call(kim, 'post', `/${id}/take-over`).expect(200);
    const f = await read(id, 'sum.js');
    await save(kim, id, 'sum.js', 'exports.sum = (a, b) => b + a;\n', f.version).expect(200);
    await call(kim, 'post', `/${id}/hand-back`, {}).expect(200);
    const m = await until(id, 'AWAITING_REVIEW');
    expect(m.steps.filter((s) => s.kind === 'REVIEW' && s.status === 'DONE')).toHaveLength(reviews * 2);
    expect(m.steps.filter((s) => s.kind === 'FIX')).toHaveLength(0);
    expect((m.checks as { sha: string }).sha).not.toBe((first.checks as { sha: string }).sha);
    expect(model.asked.some((q) => isReview(q) && JSON.stringify(q.messages).includes('b + a'))).toBe(true);
  });

  it('gives the team a new step when everything was done and the person asks for more', async () => {
    const id = await start();
    await until(id, 'AWAITING_REVIEW');
    // Nobody looked at it for two days. That is not the team's time, so its limit of an hour is still open.
    await prisma.$executeRaw`UPDATE "missions" SET "startedAt" = "startedAt" - interval '2 days', "updatedAt" = "updatedAt" - interval '2 days' WHERE "id" = ${id}`;
    await call(kim, 'post', `/${id}/take-over`).expect(200);
    answer = (q) => (q.task.includes('Now add minus') && !isReview(q) ? (q.toolResults.length ? 'Added.' : write('minus.js', 'exports.minus = (a, b) => a - b;\n')) : goodTeam(q));
    await call(kim, 'post', `/${id}/hand-back`, { note: 'Now add minus' }).expect(200);
    const m = await until(id, 'AWAITING_REVIEW');
    expect(m.steps.find((s) => s.kind === 'FIX')).toMatchObject({ status: 'DONE', title: "Carry on from Kim's changes" });
    expect(git(m, 'ls-tree', '--name-only', m.branch!)).toContain('minus.js');
  });

  it('marks a step done by hand and tells the next agent who did it', async () => {
    answer = (q) => (isPlan(q) ? PLAN : who(q) === 'Byte' ? 'HANG' : goodTeam(q));
    const id = await start();
    await expect.poll(() => prisma.agentRun.count({ where: { status: 'RUNNING', missionStep: { title: 'Write sum' } } }), { timeout: 20_000 }).toBe(1);
    await call(kim, 'post', `/${id}/take-over`).expect(200);
    await save(kim, id, 'sum.js', SUM).expect(200);
    await call(kim, 'post', `/${id}/hand-back`, { finished: ['nope'] }).expect(400);
    const key = (await load(id)).steps.find((s) => s.title === 'Write sum')!.key;
    await call(kim, 'post', `/${id}/hand-back`, { finished: [key] }).expect(200);
    const m = await until(id, 'AWAITING_REVIEW');
    expect(m.steps.find((s) => s.key === key)).toMatchObject({ status: 'DONE', result: { by: 'Kim', changedFiles: ['sum.js'] } });
    expect(model.asked.find((q) => who(q) === 'Dotty')!.task).toContain('Kim finished "Write sum"');
  });

  it('keeps everybody else out, and an admin can step in', async () => {
    const id = await start();
    await until(id, 'AWAITING_REVIEW');
    const pat = await person('Pat', 'ENGINEER', kim.organizationId);
    await call(pat, 'post', `/${id}/take-over`).expect(404); // not on the project
    await prisma.projectMember.create({ data: { projectId, userId: pat.id, role: 'ENGINEER' } });
    await call(kim, 'post', `/${id}/take-over`).expect(200);
    await call(pat, 'post', `/${id}/take-over`).expect(409);
    await save(pat, id, 'x.js', 'x').expect(403);
    await call(pat, 'post', `/${id}/hand-back`, {}).expect(403);
    await call(pat, 'post', `/${id}/cancel`).expect(403);
    await call(kim, 'post', `/${id}/decide`, { decision: 'accept' }).expect(409);
    await save(kim, id, 'kept.js', 'kept\n').expect(200);
    await call(boss, 'post', `/${id}/cancel`).expect(200);
    const m = await load(id);
    expect(m.status).toBe('CANCELLED');
    expect(git(m, 'ls-tree', '--name-only', m.branch!)).toContain('kept.js');
  });

  it('never reaches outside the folder or into git\'s own files, and never overwrites a newer version', async () => {
    const id = await start();
    await until(id, 'AWAITING_REVIEW');
    const { dir } = (await call(kim, 'post', `/${id}/take-over`).expect(200)).body.data;
    for (const bad of ['../out.txt', '/etc/x', 'C:\\x', '.git', '.GIT/config', 'a/.git/hooks/x', '.git./x', 'git~1/x', 'a//b', 'x:stream', '']) expect((await save(kim, id, bad, 'x')).status, bad).toBe(400);
    const outside = path.join(home, 'outside');
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, 's.txt'), 'secret');
    await fs.symlink(outside, path.join(dir, 'link'), 'junction');
    await call(kim, 'get', `/${id}/file?path=link/s.txt`).expect((r) => expect(r.status).toBeGreaterThanOrEqual(400));
    expect((await save(kim, id, 'link/new.txt', 'x')).status).toBeGreaterThanOrEqual(400);
    await expect(fs.stat(path.join(outside, 'new.txt'))).rejects.toThrow();
    await fs.unlink(path.join(dir, 'link')).catch(() => fs.rmdir(path.join(dir, 'link')));

    const f = await read(id, 'sum.js');
    await fs.writeFile(path.join(dir, 'sum.js'), 'exports.sum = 1;\r\n');
    await save(kim, id, 'sum.js', 'mine', f.version).expect(409);
    const now = await read(id, 'sum.js');
    expect(now.content).toBe('exports.sum = 1;\n');
    await save(kim, id, 'sum.js', 'exports.sum = 2;\n', now.version).expect(200);
    expect(await fs.readFile(path.join(dir, 'sum.js'), 'utf8')).toBe('exports.sum = 2;\r\n');
    await fs.writeFile(path.join(dir, 'pic.png'), Buffer.from([0x89, 0, 0xff]));
    await call(kim, 'get', `/${id}/file?path=pic.png`).expect(400);

    execFileSync('git', ['switch', '-q', '-c', 'elsewhere'], { cwd: dir });
    const res = await call(kim, 'post', `/${id}/hand-back`, {}).expect(409);
    expect(JSON.stringify(res.body)).toContain('not on the mission');
    expect((await load(id)).status).toBe('TAKEN_OVER');
  });
});

describe('commenting on lines', () => {
  it('sends every comment with its line to the team, and shows what became of it', async () => {
    const id = await start();
    await until(id, 'AWAITING_REVIEW');
    await call(kim, 'post', `/${id}/decide`, { decision: 'changes' }).expect(400);
    await call(kim, 'post', `/${id}/comments`, { path: 'nope.js', line: 1, body: 'x' }).expect(400);
    await call(kim, 'post', `/${id}/comments`, { path: 'sum.js', line: 99, body: 'x' }).expect(400);
    const wrong = (await call(kim, 'post', `/${id}/comments`, { path: 'sum.js', line: 1, body: 'Typo' }).expect(201)).body.data;
    await call(boss, 'delete', `/${id}/comments/${wrong.id}`).expect(200);
    await call(kim, 'post', `/${id}/comments`, { path: 'sum.js', line: 1, body: 'Refuse anything that is not a number' }).expect(201);
    const kept = (await call(kim, 'post', `/${id}/comments`, { path: 'sum.test.js', line: 4, body: 'Test a wrong input too' }).expect(201)).body.data;
    expect(kept.quote).toContain("test('adds'");

    const better = "exports.sum = (a, b) => { if (typeof a !== 'number') throw new TypeError('number'); return a + b; };\n";
    answer = (q) => (q.task.includes('comments on single lines') ? (q.toolResults.length ? 'Both done.' : write('sum.js', better)) : goodTeam(q));
    await call(kim, 'post', `/${id}/decide`, { decision: 'changes' }).expect(200);
    await until(id, 'AWAITING_REVIEW');
    const asked = model.asked.find((q) => q.task.includes('comments on single lines'))!.task;
    expect(asked).toContain('1. sum.js, line 1: `exports.sum = (a, b) => a + b;`\n   Refuse anything that is not a number');
    expect(asked).toContain('2. sum.test.js, line 4:');
    const { lineComments } = (await call(kim, 'get', `/${id}`).expect(200)).body.data;
    // The truth from the files: the agent said both, but touched only one of the lines.
    expect(lineComments.map((c: { path: string; now: string; stepKey: string; author: string }) => [c.path, c.now, c.stepKey, c.author])).toEqual([['sum.js', 'changed', 'fix-1', 'Kim'], ['sum.test.js', 'same', 'fix-1', 'Kim']]);
    await call(kim, 'delete', `/${id}/comments/${kept.id}`).expect(409);
    await call(kim, 'patch', `/${id}/comments/${kept.id}`, { settled: true }).expect(200);

    const byte = await prisma.user.findFirstOrThrow({ where: { name: 'Byte' } });
    const dotty = await prisma.user.findFirstOrThrow({ where: { name: 'Dotty' } });
    expect((await prisma.agentCorrection.findMany({ orderBy: { text: 'asc' } })).map((c) => [c.source, c.agentId])).toEqual([['line_comment', byte.id], ['line_comment', dotty.id]]);
  });
});

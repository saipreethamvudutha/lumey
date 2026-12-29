/**
 * Team missions, end to end: real Postgres, real worker pool, real git, real tools, real HTTP.
 * Only the model's words are scripted.
 */
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MissionStatus } from '@prisma/client';
import { disconnectTestPrisma, ensureTestOrg, getTestPrisma, prepareSchema, resetDb } from './harness';
import { startScriptedModel, type Asked, type Said } from './scriptedModel';
import { RunWorkerPool } from '../../modules/agent-runtime/runWorker';
import { MissionEngine } from '../../modules/team/missionEngine';
import { syncPermissionDefinitions } from '../../services/permissionSync.service';
import { ensureLumeys, listAgents } from '../../modules/team/roster';
import * as missions from '../../modules/team/missions.service';
import type { Checks, MissionWorkspace } from '../../modules/team/missionWorkspace';
import { dataDir, ensureLocalRepo } from '../../modules/team/missionWorkspace';

const prisma = getTestPrisma();
let answer: (q: Asked) => Said;
let model: Awaited<ReturnType<typeof startScriptedModel>>;
let pool: RunWorkerPool;
let engine: MissionEngine;
let home: string;
let viewer: missions.Viewer;
let projectId: string;

const isPlan = (q: Asked) => q.system.includes('You coordinate a small team');
const isReview = (q: Asked) => q.system.includes('reviewing work done by your teammates');
const isExamples = (q: Asked) => q.system.includes('from its goal alone');
const isJudge = (q: Asked) => q.system.includes('Two programs were written');
const who = (q: Asked) => /Who you are: (\w+)/.exec(q.system)?.[1] ?? '';
const write = (file: string, content: string): Said => ({ call: 'write_file', args: { path: file, content } });
const plan = (...steps: object[]) => JSON.stringify({ steps });
const APPROVE = '{"verdict":"approve","summary":"Looks right.","issues":[]}';
const SUM = 'exports.sum = (a, b) => a + b;\n';
const SUM_TEST = "const { test } = require('node:test');\nconst assert = require('node:assert');\nconst { sum } = require('./sum');\ntest('adds', () => assert.strictEqual(sum(2, 3), 5));\n";
const BUILD_AND_TEST = plan(
  { id: 'a', agent: 'byte', title: 'Write sum', instructions: 'Create sum.js', files: ['sum.js'], depends_on: [] },
  { id: 'b', agent: 'dotty', title: 'Test sum', instructions: 'Create sum.test.js', files: ['sum.test.js'], depends_on: ['a'] },
);

function goodTeam(q: Asked): Said {
  if (isPlan(q)) return BUILD_AND_TEST;
  if (isReview(q)) return APPROVE;
  if (q.toolResults.length) return 'Done.';
  return who(q) === 'Byte' ? write('sum.js', SUM) : write('sum.test.js', SUM_TEST);
}

/** Everything about examples is answered here, so other tests need not know they exist. */
const EXAMPLES = JSON.stringify({ checks: [[1, 1, 2], [2, 3, 5], [0, 4, 4]].map(([a, b, gives]) => ({ setup: "const { sum } = require('./sum');", call: `sum(${a}, ${b})`, gives })) });
let examples = EXAMPLES;
let fooled = false;
/** Knows how to add, unless fooled: then it sides with whatever is not the sum. */
const judge = (q: Asked) => {
  const [, a, b] = /sum\((\d+), (\d+)\)/.exec(q.task) ?? [];
  const right = q.task.includes(`\nA: ${Number(a) + Number(b)}\n`) ? 'A' : 'B';
  return fooled ? (right === 'A' ? 'B' : 'A') : right;
};

async function until(id: string, ...states: MissionStatus[]) {
  for (const end = Date.now() + 60_000; Date.now() < end; ) {
    const m = await prisma.mission.findUniqueOrThrow({ where: { id }, include: { steps: { orderBy: { position: 'asc' }, include: { agent: { select: { name: true } }, runs: true } }, events: { orderBy: { at: 'asc' } } } });
    if (states.includes(m.status)) return m;
    if (['BLOCKED', 'AWAITING_REVIEW', 'CANCELLED', 'COMPLETED'].includes(m.status)) throw new Error(`mission is ${m.status}: ${m.blockedReason ?? m.summary}\n${m.events.map((e) => `${e.type}: ${e.message}`).join('\n')}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  const m = await prisma.mission.findUniqueOrThrow({ where: { id }, include: { steps: { include: { runs: true } }, events: true } });
  throw new Error(`timed out in ${m.status}: ${JSON.stringify(m.steps.map((s) => [s.key, s.status, s.runs.map((r) => [r.status, r.error])]))}`);
}
const git = (m: { workspace: unknown }, ...args: string[]) => execFileSync('git', args, { cwd: (m.workspace as MissionWorkspace).repoPath, encoding: 'utf8' });

beforeAll(async () => {
  await prepareSchema();
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-missions-'));
  model = await startScriptedModel((q) => (isExamples(q) ? examples : isJudge(q) ? `{"why":"","answer":"${judge(q)}"}` : answer(q)));
  Object.assign(process.env, { LUMEY_DATA_DIR: home, LUMEY_LOCAL_MODEL: 'scripted', LUMEY_LOCAL_MODEL_URL: model.url });
  delete process.env.LUMEY_RUN_REPO_PATH;
});
beforeEach(async () => {
  await resetDb();
  model.asked.length = 0;
  answer = goodTeam;
  examples = EXAMPLES;
  fooled = false;
  const organizationId = await ensureTestOrg();
  await syncPermissionDefinitions(); // what every server start does
  await ensureLumeys(organizationId);
  const user = await prisma.user.create({ data: { email: 'pm@example.com', name: 'PM', passwordHash: 'x', role: 'SUPER_ADMIN', organizationId } });
  const project = await prisma.project.create({ data: { organizationId, name: 'Calc', slug: 'calc', category: 'PLATFORM', phase: 'DEVELOPMENT', members: { create: { userId: user.id, role: 'SUPER_ADMIN' } } } });
  viewer = user;
  projectId = project.id;
  pool = new RunWorkerPool();
  pool.start({ concurrency: 2, leaseMs: 10_000, pollIntervalMs: 50, workerIdPrefix: `t-${Date.now()}` });
  engine = new MissionEngine();
  drive = setInterval(() => void engine.tick(), 100);
});
let drive: NodeJS.Timeout;
afterEach(async () => {
  clearInterval(drive);
  await engine.stop();
  await pool.stop();
});
afterAll(async () => {
  await model.close();
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  await disconnectTestPrisma();
});

describe('a mission', () => {
  it('plans, builds, tests, reviews and is delivered only when a person accepts', async () => {
    const { id } = await missions.startMission(viewer, { projectId, goal: 'Add a sum function with tests' });
    // Nobody named a team, so it is the first one, and that team's limits count.
    expect((await prisma.mission.findUniqueOrThrow({ where: { id } })).teamId).toBe((await prisma.agentTeam.findFirstOrThrow({ orderBy: { createdAt: 'asc' } })).id);
    const m = await until(id, 'AWAITING_REVIEW');

    expect(m.steps.map((s) => [s.kind, s.agent.name, s.status])).toEqual([
      ['PLAN', 'Bloop', 'DONE'], ['WORK', 'Byte', 'DONE'], ['WORK', 'Dotty', 'DONE'], ['REVIEW', 'Bonk', 'DONE'], ['REVIEW', 'Glitch', 'DONE'],
    ]);
    expect((m.checks as unknown as Checks)).toMatchObject({ command: 'node --test', passed: true, exitCode: 0 });
    expect(m.summary).toContain('The tests pass');
    expect(m.summary).toContain('Approved by Bonk and Glitch');
    // Each agent worked for itself, and its run says so.
    expect(m.steps.every((s) => s.runs.length === 1 && s.runs[0].agentId === s.agentId && s.runs[0].status === 'SUCCEEDED')).toBe(true);
    // Dotty was told what Byte did and could not commit or hand out work.
    const dotty = model.asked.find((q) => who(q) === 'Dotty')!;
    expect(dotty.task).toContain('Byte finished "Write sum"');
    expect(dotty.tools).not.toEqual(expect.arrayContaining(['git_commit']));
    expect(dotty.tools).not.toEqual(expect.arrayContaining(['delegate']));
    // Nothing reached the project yet.
    expect(git(m, 'ls-tree', '--name-only', 'main')).not.toContain('sum.js');

    const detail = await missions.getMission(viewer, id);
    expect(detail.files.map((f) => f.path)).toEqual(['sum.js', 'sum.test.js']);
    await missions.decide(viewer, id, 'accept');
    expect(git(m, 'ls-tree', '--name-only', 'main')).toContain('sum.js');
    expect(await fs.readFile(path.join((m.workspace as unknown as MissionWorkspace).repoPath, 'sum.js'), 'utf8')).toBe(SUM);
    expect((await prisma.task.findUniqueOrThrow({ where: { id: m.taskId } })).status).toBe('DONE');
    const moves = await prisma.taskStatusHistory.findMany({ where: { taskId: m.taskId }, orderBy: { changedAt: 'asc' } });
    expect(moves.map((x) => [x.toStatus, x.actorType, x.source, x.missionId])).toEqual([['IN_PROGRESS', 'AGENT', 'MISSION', id], ['IN_REVIEW', 'AGENT', 'MISSION', id], ['DONE', 'HUMAN', 'MISSION', id]]);
    expect(await prisma.agentMemory.count({ where: { projectId } })).toBe(1);
  });

  it('catches a bug that the tests agree with, by running examples made from the goal alone', async () => {
    const wrongTest = SUM_TEST.replace('5)', '6)');
    answer = (q) => {
      if (isPlan(q) || isReview(q)) return goodTeam(q);
      if (q.task.includes('Reviewers asked')) return [write('sum.js', SUM), write('sum.test.js', SUM_TEST), 'Fixed.'][q.toolResults.length] ?? 'Fixed.';
      if (q.toolResults.length) return 'Done.';
      return who(q) === 'Byte' ? write('sum.js', 'exports.sum = (a, b) => a * b;\n') : write('sum.test.js', wrongTest);
    };
    const { id } = await missions.startMission(viewer, { projectId, goal: 'Add a sum function with tests' });
    const m = await until(id, 'AWAITING_REVIEW');
    expect(model.asked.find(isExamples)!.task).not.toContain('a * b'); // it never saw the code
    expect(model.asked.some((q) => q.task.includes('sum(1, 1) gives 1, but the goal says 2'))).toBe(true);
    expect(git(m, 'show', `${m.branch}:sum.js`)).toBe(SUM);
    expect(m.summary).toContain('3 of 3 examples made from the goal agree.');
    // Three questions about examples in the first review, all paid for from the mission's budget.
    expect(m.steps.find((s) => s.key === 'review-1')!.runs[0].totalTokens).toBe(4 * 120);
  });

  it('shows a single odd example to the person instead of changing the code for it', async () => {
    examples = EXAMPLES.replace('"gives":5', '"gives":7');
    const goal = 'Add a sum function with tests';
    const ruledOut = await until((await missions.startMission(viewer, { projectId, goal })).id, 'AWAITING_REVIEW');
    expect(ruledOut.summary).toContain('2 of 2 examples made from the goal agree.');

    fooled = true;
    const m = await until((await missions.startMission(viewer, { projectId, goal })).id, 'AWAITING_REVIEW');
    expect(m.steps.filter((s) => s.kind === 'FIX')).toHaveLength(0);
    expect(m.summary).toContain('2 of 3 examples made from the goal agree. PLEASE CHECK:');
    expect(m.summary).toContain('gives 5, but the goal says 7');
  });

  it('sends someone back who stops before writing their file', async () => {
    let stopped = false;
    answer = (q) => {
      if (who(q) === 'Byte' && !isPlan(q) && !isReview(q) && !stopped) { stopped = true; return 'The work is complete.'; }
      return goodTeam(q);
    };
    const { id } = await missions.startMission(viewer, { projectId, goal: 'Add a sum function with tests' });
    const m = await until(id, 'AWAITING_REVIEW');
    expect(m.steps.find((s) => s.key === 's1')!.runs).toHaveLength(1);
    expect(git(m, 'log', '--format=%s', m.branch!, '--', 'sum.js')).toContain('Write sum');
  });

  it('sends back a file that cannot even be read', async () => {
    let tries = 0;
    answer = (q) => {
      if (who(q) !== 'Byte' || isPlan(q) || isReview(q)) return goodTeam(q);
      tries++;
      if (tries === 1) return write('sum.js', "import a from 'node:fs';\nimport a from 'node:os';\n");
      return tries === 3 ? write('sum.js', SUM) : 'Done.';
    };
    const { id } = await missions.startMission(viewer, { projectId, goal: 'Add a sum function with tests' });
    await until(id, 'AWAITING_REVIEW');
    expect(JSON.stringify(model.asked.map((q) => q.messages))).toContain("sum.js cannot be read: SyntaxError");
    expect(tries).toBe(4);
  });

  it('does not believe a change that touched no file, and tells the person', async () => {
    const { id } = await missions.startMission(viewer, { projectId, goal: 'Add a sum function with tests' });
    await until(id, 'AWAITING_REVIEW');
    let honest = false;
    let told = 0;
    const changeComment = (q: Asked): Said => {
      if (!JSON.stringify(q.messages).includes('no file has changed')) return 'I added the comment.';
      told++;
      return honest && !q.toolResults.length ? write('sum.js', `// Adds.\n${SUM}`) : 'I added the comment.';
    };
    answer = (q) => (/Add a comment/.test(q.task) && !isReview(q) ? changeComment(q) : goodTeam(q));
    await missions.decide(viewer, id, 'changes', 'Add a comment to sum.js');
    let m = await until(id, 'AWAITING_REVIEW');
    expect(m.steps.find((s) => s.key === 'fix-1')).toMatchObject({ status: 'DONE', attempts: 2 });
    expect(m.summary).toContain('NOTHING CHANGED in "Make the changes you asked for"');
    expect(told).toBeGreaterThan(0);
    honest = true; // told that nothing changed, it does the work, in the same run
    await missions.decide(viewer, id, 'changes', 'Add a comment to sum.js, please');
    m = await until(id, 'AWAITING_REVIEW');
    expect(git(m, 'show', `${m.branch}:sum.js`)).toContain('// Adds.');
    expect(m.steps.find((s) => s.key === 'fix-2')).toMatchObject({ status: 'DONE', attempts: 1 });
    expect(m.summary).not.toContain('NOTHING CHANGED');
  });

  it('never counts a step as done when its file was never written', async () => {
    answer = (q) => (who(q) === 'Byte' && !isPlan(q) && !isReview(q) ? 'The work is complete.' : goodTeam(q));
    const { id } = await missions.startMission(viewer, { projectId, goal: 'Add a sum function with tests' });
    const m = await until(id, 'BLOCKED');
    expect(m.blockedReason).toContain('sum.js does not exist');
    expect(m.steps.find((s) => s.key === 's1')).toMatchObject({ status: 'FAILED', attempts: 3 });
    expect(m.steps.find((s) => s.key === 's2')!.runs).toHaveLength(0);
  });

  it('sends failing tests to someone who fixes them, and does not take their word for it', async () => {
    answer = (q) => {
      if (isPlan(q) || isReview(q)) return goodTeam(q);
      if (q.toolResults.length) return 'All tests pass now.';
      if (who(q) === 'Byte') return write('sum.js', 'exports.sum = (a, b) => a - b;\n');
      return who(q) === 'Glitch' ? write('sum.js', SUM) : write('sum.test.js', SUM_TEST);
    };
    const { id } = await missions.startMission(viewer, { projectId, goal: 'Add a sum function with tests' });
    const m = await until(id, 'AWAITING_REVIEW');
    expect(m.steps.filter((s) => s.kind === 'FIX').map((s) => s.agent.name)).toEqual(['Glitch']);
    expect(m.events.filter((e) => e.type === 'checks').map((e) => (e.data as { passed: boolean }).passed)).toEqual([false, true]);
    // Glitch has now written code, so Glitch no longer reviews it.
    expect(m.steps.find((s) => s.kind === 'REVIEW' && s.agent.name === 'Glitch')?.status).toBe('SKIPPED');
  });

  it('tells a fixer who stops too early what still fails, in the same run', async () => {
    let told = '';
    answer = (q) => {
      if (isPlan(q) || isReview(q)) return goodTeam(q);
      if (who(q) !== 'Glitch') return q.toolResults.length ? 'Done.' : who(q) === 'Byte' ? write('sum.js', 'exports.sum = (a, b) => a - b;\n') : write('sum.test.js', SUM_TEST);
      const said = JSON.stringify(q.messages);
      if (q.toolResults.length) return 'Now it is fixed.';
      if (!said.includes('still fails')) return 'It is fixed.';
      told = said;
      return write('sum.js', SUM);
    };
    const { id } = await missions.startMission(viewer, { projectId, goal: 'Add a sum function with tests' });
    const m = await until(id, 'AWAITING_REVIEW');
    expect(told).toContain('AssertionError');
    expect(m.steps.filter((s) => s.kind === 'FIX').map((s) => s.runs.length)).toEqual([1]);
  });

  it('stops and asks after two rounds of fixes that do not work', async () => {
    let n = 0;
    answer = (q) => {
      if (isPlan(q)) return goodTeam(q);
      if (q.toolResults.length) return 'Fixed!';
      return who(q) === 'Dotty' ? write('sum.test.js', SUM_TEST) : write('sum.js', `exports.sum = () => ${100 + n++};\n`);
    };
    const { id } = await missions.startMission(viewer, { projectId, goal: 'Add a sum function with tests' });
    const m = await until(id, 'BLOCKED');
    expect(m.blockedReason).toContain('still fail after 2 rounds');
    expect(m.steps.filter((s) => s.kind === 'FIX')).toHaveLength(2);
    // Looking at it anyway is allowed, and says what it is.
    await missions.reviewAsIs(viewer, id);
    expect((await missions.getMission(viewer, id)).summary).toMatch(/UNFINISHED.*TESTS FAIL/);
  });

  it('acts on a review, then has the same reviewer look again', async () => {
    let bonk = 0;
    answer = (q) => {
      if (isReview(q)) return q.system.includes('You are Bonk') && bonk++ === 0 ? '{"verdict":"request_changes","summary":"No input check.","issues":["sum.js: reject strings"]}' : APPROVE;
      if (q.task.includes('Reviewers asked')) return q.toolResults.length ? 'Added.' : write('sum.js', `// checked\n${SUM}`);
      return goodTeam(q);
    };
    const { id } = await missions.startMission(viewer, { projectId, goal: 'Add a sum function with tests' });
    const m = await until(id, 'AWAITING_REVIEW');
    expect(bonk).toBe(2);
    expect(model.asked.some((q) => q.task.includes('Bonk: sum.js: reject strings'))).toBe(true);
    expect(m.summary).toContain('Approved by');
    expect(m.summary).not.toContain('NOT RESOLVED');
  });

  it('never counts a missing verdict as approval', async () => {
    answer = (q) => (isReview(q) ? 'I think it is fine, approve!' : goodTeam(q));
    const { id } = await missions.startMission(viewer, { projectId, goal: 'Add a sum function with tests' });
    const m = await until(id, 'AWAITING_REVIEW');
    expect(m.summary).toContain('NOT REVIEWED');
    expect(m.summary).not.toContain('Approved');
  });

  it('reruns a step whose changes clash with a teammate, on top of the newer version', async () => {
    let byteTries = 0;
    answer = (q) => {
      if (isPlan(q)) return plan({ id: 'a', agent: 'byte', title: 'One', instructions: 'Write notes', files: [], depends_on: [] }, { id: 'b', agent: 'glitch', title: 'Two', instructions: 'Write notes too', files: [], depends_on: [] });
      if (isReview(q)) return APPROVE;
      if (q.toolResults.length) return 'Done.';
      const again = q.task.includes('Note from Lumey: a teammate has since changed notes.txt');
      if (again) byteTries++;
      return write('notes.txt', again ? 'both\n' : `${who(q)}\n`);
    };
    const { id } = await missions.startMission(viewer, { projectId, goal: 'Two people write the same file' });
    const m = await until(id, 'AWAITING_REVIEW');
    expect(byteTries).toBe(1);
    expect(m.events.some((e) => e.type === 'retry' && e.message.includes('notes.txt'))).toBe(true);
    expect(git(m, 'show', `${m.branch}:notes.txt`)).toBe('both\n');
  });

  it('works without a usable plan', async () => {
    answer = (q) => (isPlan(q) ? 'Sure! First we should think about it.' : goodTeam(q));
    const { id } = await missions.startMission(viewer, { projectId, goal: 'Add a sum function with tests' });
    const m = await until(id, 'AWAITING_REVIEW');
    expect(m.steps.filter((s) => s.kind === 'WORK').map((s) => s.agent.name)).toEqual(['Byte', 'Dotty']);
  });
});

it('gives missions that start together in a new project one repository, also on two servers', async () => {
  vi.resetModules();
  const other = await import('../../modules/team/missionWorkspace'); // a second server: it shares the disk and nothing else
  const dirs = await Promise.all([ensureLocalRepo(projectId), other.ensureLocalRepo(projectId), ensureLocalRepo(projectId), other.ensureLocalRepo(projectId)]);
  expect(new Set(dirs).size).toBe(1);
  expect(execFileSync('git', ['rev-list', '--count', 'main'], { cwd: dirs[0], encoding: 'utf8' }).trim()).toBe('1');
  expect(execFileSync('git', ['status', '--porcelain'], { cwd: dirs[0], encoding: 'utf8' })).toBe('');
});

describe('limits and control', () => {
  it('stops at the run limit and continues when a person raises it', async () => {
    const { id } = await missions.startMission(viewer, { projectId, goal: 'Add a sum function with tests', maxRuns: 2 });
    const m = await until(id, 'BLOCKED');
    expect(m.blockedReason).toContain('limit of 2 agent runs');
    expect(m.steps.flatMap((s) => s.runs)).toHaveLength(2);
    await missions.retryMission(viewer, id, { maxRuns: 16 });
    await until(id, 'AWAITING_REVIEW');
  });

  it('stops at the token limit', async () => {
    const { id } = await missions.startMission(viewer, { projectId, goal: 'Add a sum function with tests' });
    await prisma.mission.update({ where: { id }, data: { maxTokens: 150 } });
    expect((await until(id, 'BLOCKED')).blockedReason).toContain('limit of 150 tokens');
  });

  it('waits for the plan to be accepted when asked to', async () => {
    const { id } = await missions.startMission(viewer, { projectId, goal: 'Add a sum function with tests', approvePlan: true });
    const m = await until(id, 'PLAN_READY');
    expect(m.steps.filter((s) => s.kind === 'WORK').every((s) => s.status === 'PENDING' && !s.runs.length)).toBe(true);
    await missions.acceptPlan(viewer, id);
    await until(id, 'AWAITING_REVIEW');
  });

  it('cancels a run in the middle of a model call', async () => {
    answer = (q) => (isPlan(q) ? goodTeam(q) : 'HANG');
    const { id } = await missions.startMission(viewer, { projectId, goal: 'Add a sum function with tests' });
    await expect.poll(() => model.asked.some((q) => who(q) === 'Byte'), { timeout: 20_000 }).toBe(true);
    await expect.poll(async () => (await listAgents(viewer.organizationId)).find((a) => a.name === 'Byte')?.activity.state, { timeout: 5_000 }).toBe('thinking');
    const crew = await listAgents(viewer.organizationId);
    expect(crew.find((a) => a.name === 'Bloop')?.activity).toMatchObject({ state: 'collaborating', missionId: id });
    expect(crew.find((a) => a.name === 'Mochi')?.activity.state).toBe('idle');
    await missions.cancel(viewer, id);
    await expect.poll(async () => (await prisma.agentRun.findMany({ where: { missionStep: { missionId: id } } })).map((r) => r.status).sort(), { timeout: 10_000 }).toEqual(['CANCELLED', 'SUCCEEDED']);
    expect((await until(id, 'CANCELLED')).steps.some((s) => s.status === 'PENDING' || s.status === 'RUNNING')).toBe(false);
  });

  it('carries on after the server stops mid-mission', async () => {
    let hang = true;
    answer = (q) => (who(q) === 'Dotty' && hang ? 'HANG' : goodTeam(q));
    const { id } = await missions.startMission(viewer, { projectId, goal: 'Add a sum function with tests' });
    await expect.poll(() => model.asked.some((q) => who(q) === 'Dotty'), { timeout: 20_000 }).toBe(true);
    await engine.stop();
    await pool.stop();
    hang = false;
    pool = new RunWorkerPool();
    pool.start({ concurrency: 2, leaseMs: 10_000, pollIntervalMs: 50, workerIdPrefix: `again-${Date.now()}` });
    engine = new MissionEngine();
    const m = await until(id, 'AWAITING_REVIEW');
    expect(m.steps.filter((s) => s.kind === 'WORK').every((s) => s.attempts === 1)).toBe(true); // continued, not redone
  });

  it('gives up on a model that keeps failing, and says so', async () => {
    answer = (q) => (isPlan(q) ? goodTeam(q) : { status: 400 });
    const { id } = await missions.startMission(viewer, { projectId, goal: 'Add a sum function with tests' });
    const m = await until(id, 'BLOCKED');
    expect(m.blockedReason).toContain('after 3 tries');
    expect((await listAgents(viewer.organizationId)).find((a) => a.name === 'Byte')?.activity).toMatchObject({ state: 'failed', detail: expect.stringContaining('400') });
  });

  it('does not let an outsider see or steer it', async () => {
    const { id } = await missions.startMission(viewer, { projectId, goal: 'Add a sum function with tests', approvePlan: true });
    const other = await prisma.user.create({ data: { email: 'eng@example.com', name: 'E', passwordHash: 'x', role: 'ENGINEER', organizationId: viewer.organizationId } });
    await expect(missions.getMission(other, id)).rejects.toThrow('not found');
    await expect(missions.cancel(other, id)).rejects.toThrow('not found');
    await expect(missions.startMission(other, { projectId, goal: 'Do something else' })).rejects.toThrow('not found');
    await missions.cancel(viewer, id);
  });
});

it('keeps project repositories in the data folder', () => {
  expect(dataDir()).toBe(path.resolve(home));
});

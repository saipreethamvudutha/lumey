/** From a correction to a skill the agent works with. Real Postgres and HTTP; the model's words are scripted. */
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { User, UserRole } from '@prisma/client';
import { disconnectTestPrisma, ensureTestOrg, getTestPrisma, prepareSchema, resetDb } from './harness';
import { startScriptedModel, type Asked, type Said } from './scriptedModel';
import { errorHandler } from '../../middleware/errorHandler';
import { teamModule } from '../../modules/team';
import { considerCorrections } from '../../modules/agent-runtime/agentLearning';
import { ensureLumeys } from '../../modules/team/roster';
import { recordCorrections } from '../../services/agentCorrection.service';
import { recordApprovalDecision } from '../../services/runApproval.service';
import { resolveAgentSkills } from '../../services/agentSkill.service';
import { syncPermissionDefinitions } from '../../services/permissionSync.service';
import { generateAccessToken } from '../../utils/jwt';

const prisma = getTestPrisma();
const app = express().use(express.json());
for (const r of teamModule.routes!) app.use(r.path, r.router);
app.use(errorHandler);

const RULE = JSON.stringify({ worth_keeping: true, name: 'Money in cents', rule: 'Keep every amount of money as a whole number of cents.' });
let answer: (q: Asked) => Said;
let model: Awaited<ReturnType<typeof startScriptedModel>>;
let org: string;
let boss: User;
let kim: User;
let pat: User;
let byte: string;
let projectId: string;
let n = 0;

const person = (name: string, role: UserRole) => prisma.user.create({ data: { email: `${name}${++n}@example.com`, name, passwordHash: 'x', role, organizationId: org, canViewAgents: true } });
const call = (u: User, method: 'get' | 'post', url: string, body?: object) => request(app)[method](`/api/v1/skill-suggestions${url}`).set({ Authorization: `Bearer ${generateAccessToken({ userId: u.id, role: u.role, tv: u.tokenVersion })}` }).send(body);
const card = (labels: string[] = []) => prisma.task.create({ data: { projectId, title: 'A card', taskNumber: ++n, creatorId: boss.id, labels } });
async function correct(text: string, labels?: string[]) {
  const t = await card(labels);
  await recordCorrections({ organizationId: org, taskId: t.id, missionId: null, link: `/projects/${projectId}/tasks/${t.id}` }, kim.id, 'changes_requested', [{ agentId: byte, text }]);
}
const pending = async (u: User) => (await call(u, 'get', '').expect(200)).body.data;

beforeAll(async () => {
  await prepareSchema();
  model = await startScriptedModel((q) => answer(q));
  Object.assign(process.env, { LUMEY_LOCAL_MODEL: 'scripted', LUMEY_LOCAL_MODEL_URL: model.url });
});
beforeEach(async () => {
  await resetDb();
  model.asked.length = 0;
  answer = () => RULE;
  org = await ensureTestOrg();
  await syncPermissionDefinitions();
  await ensureLumeys(org);
  [boss, kim, pat] = [await person('Boss', 'SUPER_ADMIN'), await person('Kim', 'ENGINEER'), await person('Pat', 'ENGINEER')];
  byte = (await prisma.user.findFirstOrThrow({ where: { organizationId: org, name: 'Byte' } })).id;
  await prisma.agentProfile.update({ where: { userId: byte }, data: { ownerId: kim.id } });
  projectId = (await prisma.project.create({ data: { organizationId: org, name: 'Shop', slug: `shop-${++n}`, category: 'PLATFORM', phase: 'DEVELOPMENT', members: { create: { userId: kim.id, role: 'ENGINEER' } } } })).id;
});
afterAll(async () => {
  await model.close();
  await disconnectTestPrisma();
});

describe('learning from corrections', () => {
  it('drafts a skill that does nothing until the overseer approves it', async () => {
    await correct('Prices must be in cents, not in floating point euros.');
    expect(await considerCorrections()).toBe(1);
    expect(model.asked[0].messages[1].content).toContain('Prices must be in cents');
    expect((await resolveAgentSkills(byte)).skills).toEqual([]);
    expect(await prisma.notification.findMany({ where: { type: 'skill_suggested' } })).toMatchObject([{ userId: kim.id, title: 'Byte could learn: Money in cents' }]);

    const [s] = await pending(kim);
    expect(s).toMatchObject({ name: 'Money in cents', fromPrivateWork: false, corrections: [{ text: 'Prices must be in cents, not in floating point euros.', author: 'Kim' }] });
    expect(await pending(pat)).toEqual([]);
    await call(pat, 'post', `/${s.id}/approve`, { name: 'x', persona: 'y' }).expect(403);
    await call(kim, 'post', `/${s.id}/approve`, { name: 'Cents', persona: 'Use whole cents.' }).expect(200);
    expect((await resolveAgentSkills(byte)).skills).toMatchObject([{ name: 'Cents', persona: 'Use whole cents.', allowedTools: null, model: null }]);
    await call(boss, 'post', `/${s.id}/dismiss`).expect(409);
    expect(await considerCorrections()).toBe(0);
  });

  it('adds a rule to a skill that exists, and leaves nothing behind when that fails', async () => {
    await correct('Prices in cents');
    await considerCorrections();
    const [s] = await pending(kim);
    const theirs = await prisma.agentSkill.create({ data: { organizationId: org, slug: 'theirs', name: 'Theirs', persona: 'Old.', createdById: pat.id } });
    await call(kim, 'post', `/${s.id}/approve`, { name: 'x', persona: 'y', addToSkillId: theirs.id }).expect(403);
    await prisma.agentSkill.create({ data: { organizationId: org, slug: 'cents', name: 'Cents', persona: 'Taken.', createdById: pat.id } });
    await call(kim, 'post', `/${s.id}/approve`, { name: 'Cents', persona: 'y' }).expect(409);
    expect(await pending(kim)).toHaveLength(1);
    await call(boss, 'post', `/${s.id}/approve`, { name: 'x', persona: 'New.', addToSkillId: theirs.id }).expect(200);
    expect(await prisma.agentSkill.findUniqueOrThrow({ where: { id: theirs.id } })).toMatchObject({ persona: 'Old.\n\nNew.', version: 2 });
    expect((await resolveAgentSkills(byte)).skills.map((x) => x.name)).toEqual(['Theirs']);
  });

  it('suggests nothing for one-off remarks, for what it knows already, or twice', async () => {
    answer = () => '{"worth_keeping":false,"name":"","rule":""}';
    await correct('Rename this button to Save');
    await considerCorrections();
    answer = () => RULE;
    await correct('Cents please');
    await considerCorrections();
    await correct('Cents please, again');
    await considerCorrections();
    expect(await prisma.skillSuggestion.count()).toBe(1);
  });

  it('tries again later when the model is away, and lets two servers draft only once', async () => {
    answer = () => ({ status: 400 });
    await correct('Prices in cents');
    await considerCorrections();
    expect(await prisma.agentCorrection.findMany()).toMatchObject([{ consideredAt: null, attempts: 1 }]);
    answer = () => RULE;
    expect(await considerCorrections()).toBe(0);
    const later = Date.now() + 11 * 60_000;
    expect((await Promise.all([considerCorrections(later), considerCorrections(later)])).sort()).toEqual([0, 1]);
    expect(await prisma.skillSuggestion.count()).toBe(1);
  });

  it('keeps private work in the house, and says where a rule came from', async () => {
    await prisma.modelProviderConfig.create({ data: { organizationId: org, kind: 'FRONTIER', slot: 'FRONTIER', baseUrl: 'http://127.0.0.1:9/v1', model: 'hosted', apiKeySealed: null } });
    await prisma.agentPolicy.upsert({ where: { userId: byte }, create: { userId: byte, model: 'hosted', modelTier: 'FRONTIER' }, update: { model: 'hosted', modelTier: 'FRONTIER' } });
    await prisma.modelRoutePolicy.create({ data: { organizationId: org, name: 'private stays here', matchRules: { labels: ['privacy:restricted'] }, orderedTargets: [{ kind: 'LOCAL' }], fallbackRules: { strict: true }, budgetRules: {} } });
    await correct('The patient id is never logged', ['privacy:restricted']);
    await considerCorrections();
    expect(model.asked).toHaveLength(1);
    expect((await pending(kim))[0].fromPrivateWork).toBe(true);
    // An overseer who is not on the project reads the rule, not what was said there.
    await prisma.projectMember.deleteMany();
    expect((await pending(kim))[0].corrections[0]).toMatchObject({ text: null, link: null, author: null });
  });

  it('never mixes the words of two tasks, sends no unapproved draft, and drops words of a deleted task', async () => {
    await correct('Only for the first task');
    await correct('Only for the second task');
    await considerCorrections();
    answer = () => '{"worth_keeping":false,"name":"","rule":""}';
    await considerCorrections();
    const said = model.asked.map((q) => String(q.messages[1].content));
    expect(said).toHaveLength(2);
    expect(said[0]).not.toContain('second task');
    expect(said[1]).not.toMatch(/first task|whole number of cents/);
    await correct('From a task that is gone');
    await prisma.task.deleteMany({ where: { id: (await prisma.agentCorrection.findFirstOrThrow({ where: { text: { contains: 'gone' } } })).taskId! } });
    await considerCorrections();
    expect(model.asked).toHaveLength(2);
  });

  it('counts a refused action with a reason as a correction', async () => {
    const t = await card();
    const run = await prisma.agentRun.create({ data: { taskId: t.id, agentId: byte, organizationId: org, projectId, adapterId: 'native', status: 'AWAITING_INPUT' } });
    const ask = () => prisma.runApprovalRequest.create({ data: { runId: run.id, action: 'run_command', summary: 'Run npm install' } });
    await recordApprovalDecision({ approvalId: (await ask()).id, approved: false, userId: kim.id });
    await recordApprovalDecision({ approvalId: (await ask()).id, approved: false, reason: 'We never add packages without asking', userId: kim.id });
    expect(await prisma.agentCorrection.findMany()).toMatchObject([{ source: 'refused', agentId: byte, text: 'Refused "Run npm install": We never add packages without asking' }]);
  });
});

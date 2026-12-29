/** Alerts outside Lumey: real Postgres and HTTP, a mail server and a Slack of our own. Nothing is really sent. */
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User, UserRole } from '@prisma/client';
import { disconnectTestPrisma, ensureTestOrg, getTestPrisma, prepareSchema, resetDb } from './harness';
import { startFakeSlack } from './fakeSlack';
import { startFakeSmtp, type FakeSmtp } from '../fakeSmtp';
import { errorHandler } from '../../middleware/errorHandler';
import alertRoutes from '../../routes/alert.routes';
import { sendAlerts } from '../../services/alert.service';
import { createNotification } from '../../services/notification.service';
import { syncPermissionDefinitions } from '../../services/permissionSync.service';
import { generateAccessToken } from '../../utils/jwt';

const decided = vi.hoisted(() => [] as { approvalId: string; approved: boolean; userId: string }[]);
vi.mock('../../modules/agent-runtime/runOrchestrator', () => ({ decideApproval: async (d: (typeof decided)[number]) => { decided.push(d); } }));
import { slackButtons } from '../../modules/agent-runtime/slackButtons';

const prisma = getTestPrisma();
const app = express().use(express.json()).use('/api/v1', alertRoutes).use(errorHandler);
const people: Record<string, string> = {};
let slack: Awaited<ReturnType<typeof startFakeSlack>>;
let smtp: FakeSmtp;
let org: string;
let boss: User;
let kim: User;
let n = 0;

const person = async (name: string, role: UserRole, organizationId = org) => {
  const u = await prisma.user.create({ data: { email: `${name.toLowerCase()}${++n}@example.com`, name, passwordHash: 'x', role, organizationId } });
  people[u.email] = `U${name.toUpperCase()}`;
  return u;
};
const call = (u: User, method: 'get' | 'post' | 'put' | 'delete', url: string, body?: object) => request(app)[method](`/api/v1/alerts${url}`).set({ Authorization: `Bearer ${generateAccessToken({ userId: u.id, role: u.role, tv: u.tokenVersion })}` }).send(body);
const mailTo = () => ({ host: '127.0.0.1', port: smtp.port, security: 'none', user: null, from: 'lumey@example.com' });
const wants = (over: object = {}) => ({ email: true, slack: false, types: ['agent_needs_you', 'agent_run_failed'], afterMinutes: 5, ...over });
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);
const tell = (over: object = {}) => createNotification({ userId: kim.id, type: 'agent_needs_you', title: 'Byte needs you: Secret merger', body: 'May I delete the table?', link: '/inbox', ...over });

beforeAll(async () => {
  await prepareSchema();
  slack = await startFakeSlack(people);
  smtp = await startFakeSmtp();
  process.env.LUMEY_SLACK_API_URL = slack.url;
});
beforeEach(async () => {
  slackButtons.stop();
  await resetDb();
  slack.calls.length = smtp.mails.length = smtp.lines.length = decided.length = slack.heard.length = 0;
  slack.fail = smtp.reject = null;
  org = await ensureTestOrg();
  await syncPermissionDefinitions();
  [boss, kim] = [await person('Boss', 'SUPER_ADMIN'), await person('Kim', 'ENGINEER')];
});
afterAll(async () => {
  slackButtons.stop();
  delete process.env.LUMEY_SLACK_API_URL;
  await Promise.all([slack.close(), smtp.close()]);
  await disconnectTestPrisma();
});

describe('email', () => {
  beforeEach(async () => { await call(boss, 'put', '/channels/email', { mail: mailTo() }).expect(200); });

  it('sends nothing to anybody who did not ask for it', async () => {
    await tell();
    expect(await sendAlerts(later(60))).toBe(0);
  });

  it('waits, then says once that something waits, without saying what', async () => {
    await call(kim, 'put', '/me', wants()).expect(200);
    await tell();
    await tell({ type: 'task_nudge' }); // not one of the kinds they chose
    expect(await sendAlerts(later(4))).toBe(0);
    expect((await Promise.all([sendAlerts(later(6)), sendAlerts(later(6))])).reduce((a, b) => a + b)).toBe(1);
    expect(await sendAlerts(later(30))).toBe(0);
    expect(smtp.mails).toHaveLength(1);
    expect(smtp.mails[0]).toMatchObject({ to: kim.email, subject: 'Lumey: An agent needs me' });
    expect(smtp.mails[0].text).toContain('/inbox');
    expect(smtp.mails[0].raw + smtp.mails[0].text).not.toMatch(/merger|delete the table/);
    await call(boss, 'put', '/channels/email', { includeDetails: true }).expect(200);
    await tell(); // points at no task, so nobody can say whether it is private
    const project = await prisma.project.create({ data: { organizationId: org, name: 'P', slug: `p-${++n}`, category: 'PLATFORM', phase: 'DEVELOPMENT' } });
    const task = (labels: string[]) => prisma.task.create({ data: { projectId: project.id, title: 'T', taskNumber: ++n, creatorId: boss.id, labels } });
    for (const labels of [['privacy:Restricted'], ['privacy:public']]) await tell({ link: `/projects/${project.id}/tasks/${(await task(labels)).id}` });
    await sendAlerts(later(6));
    expect(smtp.mails.slice(1).map((m) => m.subject).sort()).toEqual(['Byte needs you: Secret merger', 'Lumey: An agent needs me', 'Lumey: An agent needs me']);
  });

  it('keeps quiet when it was seen, answered or turned off meanwhile', async () => {
    await call(kim, 'put', '/me', wants({ afterMinutes: 0 })).expect(200);
    const seen = (await tell())!;
    await prisma.notification.update({ where: { id: seen.id }, data: { read: true } });
    const project = await prisma.project.create({ data: { organizationId: org, name: 'P', slug: `p-${++n}`, category: 'PLATFORM', phase: 'DEVELOPMENT' } });
    const task = await prisma.task.create({ data: { projectId: project.id, title: 'T', taskNumber: ++n, creatorId: boss.id } });
    const run = await prisma.agentRun.create({ data: { taskId: task.id, agentId: kim.id, organizationId: org, adapterId: 'native', status: 'RUNNING' } });
    await tell({ runId: run.id });
    expect(await sendAlerts(later(1))).toBe(0);
    expect(await prisma.alertDelivery.findMany()).toMatchObject([{ status: 'SKIPPED', note: 'Answered meanwhile.' }]);
    await tell();
    await prisma.user.update({ where: { id: kim.id }, data: { isActive: false } });
    expect(await sendAlerts(later(1))).toBe(0);
  });

  it('tries again when the server is away, gives up on a final no, and shows the admin why', async () => {
    await call(kim, 'put', '/me', wants({ afterMinutes: 0 })).expect(200);
    await tell();
    smtp.reject = '451 try later';
    await sendAlerts(later(1));
    expect(await prisma.alertDelivery.findFirstOrThrow()).toMatchObject({ status: 'PENDING', attempts: 1 });
    expect((await call(boss, 'get', '/channels')).body.data[0].lastError).toContain('451 try later');
    smtp.reject = null;
    expect(await sendAlerts(later(1.5))).toBe(0);
    expect(await sendAlerts(later(3))).toBe(1);
    expect((await call(boss, 'get', '/channels')).body.data[0].lastError).toBeNull();
    await tell();
    smtp.reject = '550 unknown';
    await sendAlerts(later(4));
    expect(await prisma.alertDelivery.count({ where: { status: 'FAILED' } })).toBe(1);
  });

  it('does not flood anybody', async () => {
    await call(kim, 'put', '/me', wants({ afterMinutes: 0 })).expect(200);
    for (let i = 0; i < 25; i++) await tell();
    await sendAlerts(later(1));
    expect(smtp.mails).toHaveLength(20);
    expect(await prisma.alertDelivery.count({ where: { status: 'SKIPPED' } })).toBe(5);
  });

  it('is set up by a super admin only, and its password never goes to another server or back out', async () => {
    await call(kim, 'get', '/channels').expect(403);
    await call(kim, 'post', '/channels/email/test').expect(403);
    await call(boss, 'put', '/channels/email', { mail: { ...mailTo(), user: 'u' }, secret: 'hunter2' }).expect(200);
    await call(boss, 'put', '/channels/email', { mail: { ...mailTo(), user: 'u', host: 'evil.example' } }).expect(400);
    await call(boss, 'put', '/channels/email', { mail: { ...mailTo(), user: 'u', host: 'mail.example' }, secret: 'x' }).expect(400); // no encryption
    await call(boss, 'put', '/channels/email', { mail: { ...mailTo(), from: 'a@b.c\r\nBcc: d@e.f' } }).expect(400);
    expect(JSON.stringify((await call(boss, 'get', '/channels')).body)).not.toMatch(/hunter2|v1:/);
    await call(boss, 'post', '/channels/email/test').expect(200);
    expect(smtp.mails).toMatchObject([{ to: boss.email }]);
  });
});

describe('Slack', () => {
  const setUp = (over: object = {}) => call(boss, 'put', '/channels/slack', { secret: 'xoxb-1', appToken: 'xapp-1', includeDetails: true, ...over }).expect(200);
  async function asks(detail: string | null = 'npm install left-pad', labels: string[] = []) {
    const project = await prisma.project.create({ data: { organizationId: org, name: 'P', slug: `p-${++n}`, category: 'PLATFORM', phase: 'DEVELOPMENT', members: { create: { userId: kim.id, role: 'ENGINEER' } } } });
    const task = await prisma.task.create({ data: { projectId: project.id, title: 'T', taskNumber: ++n, creatorId: boss.id, labels } });
    const run = await prisma.agentRun.create({ data: { taskId: task.id, agentId: boss.id, organizationId: org, projectId: project.id, adapterId: 'native', status: 'AWAITING_INPUT' } });
    const approval = await prisma.runApprovalRequest.create({ data: { runId: run.id, action: 'run_command', summary: 'Run a command', detail } });
    await tell({ runId: run.id });
    return { approval, project };
  }
  const posted = () => slack.calls.filter((c) => c.method === 'chat.postMessage');

  it('writes to the person whose address it is, with buttons only when everything can be read there', async () => {
    await setUp();
    await call(kim, 'put', '/me', wants({ email: false, slack: true, afterMinutes: 0 })).expect(200);
    const { approval } = await asks();
    await sendAlerts(later(1));
    expect(posted()).toMatchObject([{ token: 'xoxb-1', body: { channel: 'UKIM' } }]);
    const shown = JSON.stringify(posted()[0].body.blocks);
    expect(shown).toContain('npm install left-pad');
    expect(shown).toContain(approval.id);
    await asks('x'.repeat(5_000));
    await sendAlerts(later(1));
    expect(JSON.stringify(posted()[1].body.blocks)).not.toContain('lumey_allow');
    await asks('npm install left-pad', ['privacy:restricted']); // private work never leaves, whatever the channel is set to
    await sendAlerts(later(1));
    expect(JSON.stringify(posted()[2].body)).not.toMatch(/left-pad|merger|lumey_allow/);
    await setUp({ includeDetails: false });
    await asks();
    await sendAlerts(later(1));
    expect(JSON.stringify(posted()[3].body)).not.toMatch(/left-pad|merger|lumey_allow/);
  });

  it('passes on a press with the rights of the person who pressed, and of nobody else', async () => {
    await setUp();
    await call(kim, 'put', '/me', wants({ slack: true, email: false })).expect(200);
    const { approval, project } = await asks();
    slackButtons.start();
    await expect.poll(() => slack.lines.size, { timeout: 5_000 }).toBe(1);
    const press = (user: string, action_id = 'lumey_allow', value = approval.id) => slack.press({ user: { id: user }, actions: [{ action_id, value }] });
    const answers = () => slack.calls.filter((c) => c.method === 'chat.update').map((c) => c.body.text as string);

    press('USTRANGER');
    await expect.poll(() => answers().length).toBe(1);
    await prisma.projectMember.deleteMany({ where: { projectId: project.id } });
    press('UKIM');
    await expect.poll(() => answers().length).toBe(2);
    await prisma.projectMember.create({ data: { projectId: project.id, userId: kim.id, role: 'ENGINEER' } });
    await prisma.user.update({ where: { id: kim.id }, data: { isActive: false } });
    press('UKIM');
    await expect.poll(() => answers().length).toBe(3);
    await prisma.user.update({ where: { id: kim.id }, data: { isActive: true } });
    press('UKIM', 'lumey_allow', 'no-such-approval');
    await expect.poll(() => answers().length).toBe(4);
    expect(decided).toEqual([]);
    expect(answers().every((a) => a.startsWith('Not done'))).toBe(true);

    press('UKIM', 'lumey_refuse');
    await expect.poll(() => decided).toEqual([{ approvalId: approval.id, approved: false, userId: kim.id }]);
    await expect.poll(() => answers()[4]).toBe('Refused by Kim.');
    expect(slack.heard.map((h) => JSON.parse(h).envelope_id)).toHaveLength(5); // each press was acknowledged

    // Another organization cannot decide it, even through a workspace of its own.
    const { pressed } = await import('../../modules/agent-runtime/slackButtons');
    const other = await prisma.organization.create({ data: { name: 'Other', slug: `o-${++n}` } });
    const eve = await person('Eve', 'SUPER_ADMIN', other.id);
    await prisma.alertPreference.create({ data: { userId: eve.id, slack: true, slackUserId: 'UEVE' } });
    expect(await pressed(other.id, { type: 'block_actions', user: { id: 'UEVE' }, actions: [{ action_id: 'lumey_allow', value: approval.id }] })).toMatch(/^Not done/);
    expect(decided).toHaveLength(1);
  });

  it('comes back after Slack closes the line, and lets go when the channel is removed', async () => {
    await setUp();
    slackButtons.start(100);
    await expect.poll(() => slack.lines.size, { timeout: 5_000 }).toBe(1);
    for (const l of slack.lines) l.destroy();
    await expect.poll(() => slack.calls.filter((c) => c.method === 'apps.connections.open').length, { timeout: 8_000 }).toBe(2);
    await expect.poll(() => slack.lines.size, { timeout: 5_000 }).toBe(1);
    await call(boss, 'delete', '/channels/slack').expect(200);
    await expect.poll(() => slack.lines.size, { timeout: 5_000 }).toBe(0);
  });

  it('says plainly what is wrong with a setup', async () => {
    await call(kim, 'put', '/me', wants({ slack: true })).expect(400);
    await call(boss, 'put', '/channels/slack', { secret: 'nope' }).expect(400);
    await setUp();
    delete people[kim.email];
    expect(JSON.stringify((await call(kim, 'put', '/me', wants({ email: false, slack: true })).expect(400)).body)).toContain('Nobody in Slack has your email address');
  });
});

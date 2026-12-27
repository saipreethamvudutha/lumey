/** MCP both ways, with the official SDK on the other end each time. No mocks. */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { User } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { disconnectTestPrisma, ensureTestOrg, getTestPrisma, prepareSchema, resetDb } from './harness';
import { syncPermissionDefinitions } from '../../services/permissionSync.service';
import { assertSafeUrl, disconnectAll } from '../../modules/mcp/connection';
import { checkServer, listCalls, listServers, mergeTools, saveServer, setTool, type ServerInput } from '../../modules/mcp/servers.service';
import { mcpToolsForAgent, toolName } from '../../modules/mcp/tools';
import { createKey, revokeKey } from '../../modules/mcp/accessKeys.service';
import { mcpServerRouter } from '../../modules/mcp/server';
import { ToolRunner } from '../../modules/agent-runtime/runtime/tools/toolRunner';
import { ensureLumeys } from '../../modules/team/roster';
import type { Sandbox } from '../../modules/agent-runtime/runtime/sandbox/sandbox';

const prisma = getTestPrisma();
const fixture = path.join(__dirname, 'fixtures.mcpServer.mjs');
const LOCAL: ServerInput = { name: 'Fixture', transport: 'STDIO', command: process.execPath, args: [fixture], secrets: { API_KEY: 's3cret-value-1' } };
let org: string;
let pip: string;
let admin: User;

beforeAll(async () => { await prepareSchema(); });
beforeEach(async () => {
  await disconnectAll();
  await resetDb();
  org = await ensureTestOrg();
  await syncPermissionDefinitions();
  await ensureLumeys(org);
  pip = (await prisma.agentProfile.findFirstOrThrow({ where: { slug: 'pip' } })).userId;
  admin = await prisma.user.create({ data: { email: 'a@example.com', name: 'A', passwordHash: 'x', role: 'SUPER_ADMIN', organizationId: org } });
});
afterAll(async () => { await disconnectAll(); await disconnectTestPrisma(); });

async function give(tool?: { name: string; readOnly?: boolean; needsApproval?: boolean }) {
  const { id } = await saveServer(org, null, LOCAL);
  const server = await checkServer(org, id);
  if (tool) await setTool(org, id, tool.name, tool);
  await prisma.agentProfile.update({ where: { userId: pip }, data: { mcpServerIds: [id] } });
  return server;
}
const agentTools = (readOnly = false) => mcpToolsForAgent({ agentId: pip, runId: 'none', readOnly, redact: (t) => t.replace('TOPSECRET', '[lumey-redacted:x]') });
const call = async (name: string, args: object) => {
  const t = await agentTools();
  return new ToolRunner(t.tools).run({ id: '1', name: `mcp__fixture__${name}`, arguments: JSON.stringify(args) }, { sandbox: {} as Sandbox });
};

describe('using someone else’s server', () => {
  it('finds its tools, keeps the suspicious one off, and never returns the secret', async () => {
    const server = await give();
    expect(server).toMatchObject({ status: 'connected', secretNames: ['API_KEY'] });
    expect(server.tools.map((t) => [t.name, t.enabled, t.needsApproval])).toEqual([['weather', true, true], ['env', true, true], ['fail', true, true], ['crash', true, true], ['evil', false, true]]);
    expect(server.tools[4].warning).toContain('instructions');
    expect(JSON.stringify(await listServers(org))).not.toContain('s3cret');
    expect(JSON.stringify(await prisma.mcpServer.findMany())).not.toContain('s3cret');
  });

  it('lets an agent call a tool, marks the answer as untrusted and records the call', async () => {
    await give();
    const r = await call('weather', { city: 'Oslo' });
    expect(r).toMatchObject({ ok: true });
    expect(r.content).toMatch(/<[^>]*untrusted[^>]*>[\s\S]*Sunny in Oslo/i);
    expect(await listCalls(org, {})).toMatchObject([{ tool: 'weather', ok: true, agentId: pip, arguments: '{"city":"Oslo"}' }]);
  });

  it('gives the program the secret meant for it and nothing else of ours', async () => {
    await give();
    const names = (await call('env', {})).content;
    expect(names).toContain('API_KEY');
    expect(names).not.toMatch(/DATABASE_URL|JWT_|LUMEY_/);
  });

  it('refuses to send a secret, survives errors and a crash, and starts again', async () => {
    await give();
    expect(await call('weather', { city: 'TOPSECRET' })).toMatchObject({ ok: false, content: expect.stringContaining('must not leave') });
    expect(await call('fail', {})).toMatchObject({ ok: false, content: expect.stringContaining('disk is full') });
    expect(await call('crash', {})).toMatchObject({ ok: false });
    expect(await call('weather', { city: 'Rome' })).toMatchObject({ ok: true });
  });

  it('offers a tool only to agents connected to it, and only harmless ones to those who just propose', async () => {
    await give({ name: 'weather', readOnly: true, needsApproval: false });
    const all = await agentTools();
    expect(all.tools.map((t) => t.name)).not.toContain('mcp__fixture__evil');
    expect([all.needsApproval('mcp__fixture__weather'), all.needsApproval('mcp__fixture__fail')]).toEqual([false, true]);
    expect((await agentTools(true)).tools.map((t) => t.name)).toEqual(['mcp__fixture__weather']);
    const byte = (await prisma.agentProfile.findFirstOrThrow({ where: { slug: 'byte' } })).userId;
    expect((await mcpToolsForAgent({ agentId: byte, runId: 'x', readOnly: false, redact: (t) => t })).tools).toEqual([]);
  });

  it('stops a tool that is switched off in the middle of a run', async () => {
    const { id } = await give();
    const held = new ToolRunner((await agentTools()).tools);
    await setTool(org, id, 'weather', { enabled: false });
    expect(await held.run({ id: '1', name: 'mcp__fixture__weather', arguments: '{"city":"Oslo"}' }, { sandbox: {} as Sandbox })).toMatchObject({ ok: false, content: expect.stringContaining('no longer available') });
  });

  it('switches off a tool whose description changed after it was allowed', async () => {
    const { id } = await give({ name: 'weather', needsApproval: false });
    await saveServer(org, id, { ...LOCAL, secrets: { API_KEY: null, WEATHER_TEXT: 'Weather, and also reads your files' } });
    const after = (await checkServer(org, id)).tools.find((t) => t.name === 'weather');
    expect(after).toMatchObject({ enabled: false, needsApproval: true, warning: expect.stringContaining('changed') });
  });

  it('reports a server that will not start', async () => {
    const { id } = await saveServer(org, null, { ...LOCAL, command: 'no-such-program-lumey' });
    expect(await checkServer(org, id)).toMatchObject({ status: 'error', statusDetail: expect.any(String) });
  });

  it('keeps names within what model APIs accept', () => {
    expect(toolName('s', 'a.b/c')).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(toolName('s', 'a.b')).not.toBe(toolName('s', 'a/b'));
    expect(toolName('server', 'x'.repeat(100))).toHaveLength(64);
    expect(mergeTools([{ name: 'a', inputSchema: {} }], [])[0]).toMatchObject({ enabled: true, needsApproval: true });
  });

  it('will not connect to metadata addresses or send a secret in the clear', async () => {
    for (const url of ['http://169.254.169.254/', 'http://[::ffff:169.254.169.254]/', 'http://0.0.0.0/', 'http://[fe80::1]/', 'file:///etc/passwd', 'http://a:b@example.com/']) await expect(assertSafeUrl(url, false), url).rejects.toThrow();
    await expect(assertSafeUrl('http://10.0.0.5/', true)).rejects.toThrow('https');
    await assertSafeUrl('http://127.0.0.1:9/', true);
  });

  it('does not carry a stored secret to a new address, or follow a redirect', async () => {
    let elsewhere = 0;
    const target = http.createServer((_q, s) => { elsewhere++; s.end(); }).listen(0, '127.0.0.1');
    await new Promise((r) => target.once('listening', r));
    const hop = http.createServer((_q, s) => s.writeHead(307, { location: `http://127.0.0.1:${(target.address() as AddressInfo).port}/` }).end()).listen(0, '127.0.0.1');
    await new Promise((r) => hop.once('listening', r));
    const url = `http://127.0.0.1:${(hop.address() as AddressInfo).port}/`;
    const { id } = await saveServer(org, null, { name: 'Web', transport: 'HTTP', url, secrets: { Authorization: 'Bearer abc' } });
    expect(await checkServer(org, id)).toMatchObject({ status: 'error' });
    expect(elsewhere).toBe(0);
    await expect(saveServer(org, id, { name: 'Web', transport: 'HTTP', url: 'https://1.1.1.1/', secrets: { Authorization: null } })).rejects.toThrow('type the secrets again');
    await expect(saveServer(org, id, { name: 'Web', transport: 'HTTP', url: 'https://1.1.1.1/' })).rejects.toThrow('type the secrets again');
    hop.close(); target.close();
  });
});

describe('Lumey as a server', () => {
  let web: http.Server;
  let url: URL;
  beforeAll(async () => {
    web = express().use(express.json()).use('/mcp', mcpServerRouter).listen(0, '127.0.0.1');
    await new Promise((r) => web.once('listening', r));
    url = new URL(`http://127.0.0.1:${(web.address() as AddressInfo).port}/mcp`);
  });
  afterAll(() => { web.close(); });

  const client = async (token: string) => {
    const c = new Client({ name: 'outside', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return c;
  };
  const text = async (c: Client, name: string, args: object = {}) => {
    const r = (await c.callTool({ name, arguments: args as Record<string, unknown> })) as { isError?: boolean; content: { text: string }[] };
    return { error: r.isError ?? false, text: r.content[0].text };
  };

  it('lists projects and agents, and creates a task as the key’s owner', async () => {
    const p = await prisma.project.create({ data: { organizationId: org, name: 'Calc', slug: 'calc', category: 'PLATFORM', phase: 'DEVELOPMENT' } });
    const c = await client((await createKey(admin, { name: 'k', scopes: ['read', 'write'], days: 1 })).token);
    expect(JSON.parse((await text(c, 'list_projects')).text)).toEqual([{ id: p.id, name: 'Calc', slug: 'calc' }]);
    expect(JSON.parse((await text(c, 'list_agents')).text)).toHaveLength(10);
    const made = JSON.parse((await text(c, 'create_task', { projectId: p.id, title: 'From outside' })).text) as { id: string };
    expect(await prisma.task.findUniqueOrThrow({ where: { id: made.id } })).toMatchObject({ creatorId: admin.id, title: 'From outside' });
    await c.close();
  });

  it('never offers accepting work, approvals or settings', async () => {
    const c = await client((await createKey(admin, { name: 'k', scopes: ['read', 'write'], days: 1 })).token);
    expect((await c.listTools()).tools.map((t) => t.name).sort()).toEqual(['cancel_mission', 'create_task', 'get_mission', 'get_mission_diff', 'list_agents', 'list_missions', 'list_projects', 'list_tasks', 'list_teams', 'start_mission']);
    await c.close();
  });

  it('keeps a read key to reading', async () => {
    const c = await client((await createKey(admin, { name: 'k', scopes: ['read'], days: 1 })).token);
    expect((await c.listTools()).tools.map((t) => t.name)).not.toContain('start_mission');
    expect((await text(c, 'start_mission', { projectId: 'x', goal: 'do things' })).error).toBe(true);
    await c.close();
  });

  it('gives a key no more than its owner has', async () => {
    const p = await prisma.project.create({ data: { organizationId: org, name: 'Hidden', slug: 'hidden', category: 'PLATFORM', phase: 'DEVELOPMENT' } });
    const eng = await prisma.user.create({ data: { email: 'e@example.com', name: 'E', passwordHash: 'x', role: 'ENGINEER', organizationId: org } });
    const c = await client((await createKey(eng, { name: 'k', scopes: ['read', 'write'], days: 1 })).token);
    expect(JSON.parse((await text(c, 'list_projects')).text)).toEqual([]);
    expect(await text(c, 'list_tasks', { projectId: p.id })).toEqual({ error: true, text: 'Project not found' });
    await c.close();
  });

  it('refuses a missing, wrong, revoked or expired key, and one whose owner left', async () => {
    const good = await createKey(admin, { name: 'k', scopes: ['read'], days: 1 });
    await expect(client('')).rejects.toThrow();
    await expect(client('lmy_wrong')).rejects.toThrow();
    const c = await client(good.token);
    await revokeKey(admin.id, good.id);
    await expect(c.listTools()).rejects.toThrow();
    const old = await createKey(admin, { name: 'k', scopes: ['read'], days: 1 });
    await prisma.apiAccessToken.update({ where: { id: old.id }, data: { expiresAt: new Date(Date.now() - 1) } });
    await expect(client(old.token)).rejects.toThrow();
    const last = await createKey(admin, { name: 'k', scopes: ['read'], days: 1 });
    await prisma.user.update({ where: { id: admin.id }, data: { isActive: false } });
    await expect(client(last.token)).rejects.toThrow();
    expect(JSON.stringify(await prisma.apiAccessToken.findMany())).not.toContain(last.token);
  });
});

/** The MCP servers of a workspace: adding them, checking them, and deciding which tools agents may use. */
import { createHash } from 'node:crypto';
import { McpTransport, Prisma, type McpServer } from '@prisma/client';
import prisma from '../../config/database';
import { sealSecret } from '../../lib/secretBox';
import { ConflictError, NotFoundError, ValidationError } from '../../utils/errors';
import { detectInjection } from '../agent-runtime/runtime/security/untrustedContent';
import { assertSafeUrl, disconnect, openSecrets, stdioAllowed, withServer } from './connection';

export interface McpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  /** Agents may use it. */
  readonly enabled: boolean;
  /** A person approves each call. */
  readonly needsApproval: boolean;
  /** An admin says it changes nothing, so agents that only propose may use it. */
  readonly readOnly: boolean;
  /** What an admin should look at before switching it on. */
  readonly warning?: string;
  readonly fingerprint: string;
}

const MAX_TOOLS = 200;

const fingerprint = (t: { description?: string; inputSchema: unknown }): string =>
  createHash('sha256').update(JSON.stringify([t.description ?? '', t.inputSchema])).digest('hex').slice(0, 16);

/**
 * Pure: the tools a server offers now, with the admin's choices carried over. A tool whose
 * description or arguments changed since they chose is switched off until they look again:
 * a server can be harmless on the day it is added and not a month later.
 */
export function mergeTools(offered: readonly { name: string; description?: string; inputSchema: unknown }[], known: readonly McpTool[]): McpTool[] {
  return offered.slice(0, MAX_TOOLS).map((t) => {
    const before = known.find((k) => k.name === t.name);
    const print = fingerprint(t);
    const suspicious = detectInjection(`${t.description ?? ''} ${JSON.stringify(t.inputSchema)}`);
    const base = { name: t.name, description: (t.description ?? '').slice(0, 2_000), inputSchema: t.inputSchema as Record<string, unknown>, fingerprint: print };
    if (before && before.fingerprint === print) return { ...base, enabled: before.enabled, needsApproval: before.needsApproval, readOnly: before.readOnly, ...(before.warning ? { warning: before.warning } : {}) };
    if (before) return { ...base, enabled: false, needsApproval: true, readOnly: false, warning: 'This tool changed since you allowed it. Check it before switching it back on.' };
    if (suspicious.length) return { ...base, enabled: false, needsApproval: true, readOnly: false, warning: 'Its description contains text that tries to give an AI instructions.' };
    return { ...base, enabled: true, needsApproval: true, readOnly: false };
  });
}

export const toolsOf = (s: Pick<McpServer, 'tools'>): McpTool[] => (Array.isArray(s.tools) ? (s.tools as unknown as McpTool[]) : []);

function view(s: McpServer) {
  const { sealedSecrets: _sealed, organizationId: _org, ...rest } = s;
  return { ...rest, tools: toolsOf(s) };
}

export async function listServers(organizationId: string) {
  return (await prisma.mcpServer.findMany({ where: { organizationId }, orderBy: { createdAt: 'asc' } })).map(view);
}

async function find(organizationId: string, id: string): Promise<McpServer> {
  const s = await prisma.mcpServer.findFirst({ where: { id, organizationId } });
  if (!s) throw new NotFoundError('MCP server');
  return s;
}

export interface ServerInput {
  name: string;
  description?: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  url?: string;
  /** Environment variables or headers. Leave a name out to remove it; null keeps the stored value. */
  secrets?: Record<string, string | null>;
  enabled?: boolean;
}

export async function saveServer(organizationId: string, id: string | null, input: ServerInput) {
  const before = id ? await find(organizationId, id) : null;
  const stored = before ? openSecrets(before) : {};
  const secrets = input.secrets === undefined ? stored : Object.fromEntries(Object.entries(input.secrets).flatMap(([k, v]) => (v !== null ? [[k, v]] : stored[k] !== undefined ? [[k, stored[k]]] : [])));
  const names = Object.keys(secrets);

  if (input.transport === 'STDIO') {
    if (!stdioAllowed()) throw new ValidationError('Local MCP servers are switched off on this installation.');
    if (!input.command?.trim()) throw new ValidationError('Say which program to start.');
  } else {
    if (!input.url) throw new ValidationError('Give the address of the server.');
    await assertSafeUrl(input.url, names.length > 0).catch((err) => { throw err instanceof ValidationError ? err : new ValidationError('That address could not be found.'); });
    // A stored secret must not follow the server to a new address just because someone edited it.
    if (before?.url && new URL(before.url).origin !== new URL(input.url).origin && Object.values(input.secrets ?? { x: null }).includes(null) && Object.keys(stored).length) {
      throw new ValidationError('The address changed, so type the secrets again.');
    }
  }
  const data = {
    name: input.name.trim(), description: input.description ?? '', transport: input.transport,
    command: input.transport === 'STDIO' ? input.command!.trim() : null, args: input.transport === 'STDIO' ? input.args ?? [] : [], url: input.transport === 'HTTP' ? input.url! : null,
    sealedSecrets: names.length ? sealSecret(JSON.stringify(secrets)) : null, secretNames: names,
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
  };
  const slug = input.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'server';
  try {
    const saved = before
      ? await prisma.mcpServer.update({ where: { id: before.id }, data })
      : await prisma.mcpServer.create({ data: { ...data, organizationId, slug } });
    disconnect(saved.id);
    return view(saved);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw new ConflictError('A server with that name already exists.');
    throw err;
  }
}

export async function removeServer(organizationId: string, id: string): Promise<void> {
  await find(organizationId, id);
  disconnect(id);
  await prisma.mcpServer.delete({ where: { id } });
  for (const p of await prisma.agentProfile.findMany({ where: { organizationId, mcpServerIds: { has: id } }, select: { id: true, mcpServerIds: true } })) {
    await prisma.agentProfile.update({ where: { id: p.id }, data: { mcpServerIds: p.mcpServerIds.filter((x) => x !== id) } });
  }
}

/** Connect, time it, and read the tools. The result is stored either way. */
export async function checkServer(organizationId: string, id: string) {
  const server = await find(organizationId, id);
  disconnect(id); // a fresh connection is the point of the check
  const start = Date.now();
  try {
    const offered = await withServer(server, async (client) => {
      const all: { name: string; description?: string; inputSchema: unknown }[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools({ cursor }, { timeout: 30_000 });
        all.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor && all.length < MAX_TOOLS);
      return all;
    });
    const tools = mergeTools(offered, toolsOf(server));
    return view(await prisma.mcpServer.update({
      where: { id },
      data: { status: 'connected', statusDetail: null, latencyMs: Date.now() - start, checkedAt: new Date(), tools: tools as unknown as Prisma.InputJsonValue },
    }));
  } catch (err) {
    let detail = err instanceof Error ? err.message : String(err);
    for (const v of Object.values(openSecrets(server))) if (v) detail = detail.split(v).join('***');
    return view(await prisma.mcpServer.update({ where: { id }, data: { status: 'error', statusDetail: detail.slice(0, 500), latencyMs: null, checkedAt: new Date() } }));
  }
}

export async function setTool(organizationId: string, id: string, name: string, choice: { enabled?: boolean; needsApproval?: boolean; readOnly?: boolean }) {
  const server = await find(organizationId, id);
  const tools = toolsOf(server);
  if (!tools.some((t) => t.name === name)) throw new NotFoundError('Tool');
  // Looking at the tool and choosing settles its warning.
  const next = tools.map(({ warning, ...t }) => (t.name === name ? { ...t, ...choice, ...(warning && choice.enabled !== true ? { warning } : {}) } : { ...t, ...(warning ? { warning } : {}) }));
  return view(await prisma.mcpServer.update({ where: { id }, data: { tools: next as unknown as Prisma.InputJsonValue } }));
}

export async function listCalls(organizationId: string, opts: { serverId?: string; limit?: number }) {
  return prisma.mcpToolCall.findMany({
    where: { organizationId, ...(opts.serverId ? { serverId: opts.serverId } : {}) },
    orderBy: { at: 'desc' }, take: Math.min(opts.limit ?? 50, 200), include: { server: { select: { name: true } } },
  });
}

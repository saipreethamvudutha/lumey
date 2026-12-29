/**
 * Talking to someone else's MCP server.
 *
 * The server is not trusted: it gets no shell, none of our environment, a time limit,
 * and no way to steer a request to cloud metadata. Connections are kept for a minute
 * so an agent making ten calls does not start ten processes.
 */
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import type { McpServer } from '@prisma/client';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openSecret } from '../../lib/secretBox';
import { ValidationError } from '../../utils/errors';

export const CALL_TIMEOUT_MS = 60_000;
const CONNECT_TIMEOUT_MS = 30_000;
const KEEP_MS = 60_000;

export const stdioAllowed = (env: NodeJS.ProcessEnv = process.env): boolean => env.LUMEY_MCP_STDIO !== 'false';

// Addresses that hand out cloud credentials, or that mean "any address". Never a real MCP server.
const forbidden = new BlockList();
forbidden.addSubnet('169.254.0.0', 16);
forbidden.addSubnet('0.0.0.0', 8);
forbidden.addAddress('100.100.100.200');
forbidden.addSubnet('fe80::', 10, 'ipv6');
forbidden.addAddress('fd00:ec2::254', 'ipv6');
forbidden.addAddress('::', 'ipv6');
const local = new BlockList();
local.addSubnet('127.0.0.0', 8);
local.addAddress('::1', 'ipv6');

function inList(list: BlockList, address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  const a = mapped ?? address;
  return list.check(a, isIP(a) === 6 ? 'ipv6' : 'ipv4');
}

/** Throws unless this address is one an MCP server may live at. */
export async function assertSafeUrl(raw: string, hasSecrets: boolean): Promise<void> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ValidationError('That is not a valid address.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ValidationError('The address must start with https:// or http://.');
  if (url.username || url.password) throw new ValidationError('Put the credentials in a header, not in the address.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  if (addresses.some((a) => inList(forbidden, a))) throw new ValidationError('That address is not allowed.');
  if (url.protocol === 'http:' && hasSecrets && !addresses.every((a) => inList(local, a))) {
    throw new ValidationError('Use https:// for a server that needs a secret, unless it runs on this computer.');
  }
}

export function openSecrets(server: Pick<McpServer, 'sealedSecrets'>): Record<string, string> {
  return server.sealedSecrets ? (JSON.parse(openSecret(server.sealedSecrets)) as Record<string, string>) : {};
}

async function connect(server: McpServer): Promise<Client> {
  const secrets = openSecrets(server);
  const client = new Client({ name: 'lumey', version: '1.0.0' });
  if (server.transport === 'STDIO') {
    if (!stdioAllowed()) throw new ValidationError('Local MCP servers are switched off on this installation.');
    if (!server.command) throw new ValidationError('This server has no command.');
    // The SDK passes on only basics such as PATH; the secrets are the ones typed in for this server.
    await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: secrets, stderr: 'ignore' }), { timeout: CONNECT_TIMEOUT_MS });
    return client;
  }
  if (!server.url) throw new ValidationError('This server has no address.');
  const guarded = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    await assertSafeUrl(String(input), Object.keys(secrets).length > 0);
    // A redirect could lead anywhere, with the headers attached.
    return fetch(input, { ...init, redirect: 'error' });
  };
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: secrets }, fetch: guarded }), { timeout: CONNECT_TIMEOUT_MS });
  return client;
}

interface Held {
  readonly version: string;
  readonly client: Promise<Client>;
  timer: NodeJS.Timeout | null;
  users: number;
}
const held = new Map<string, Held>();

function drop(id: string, h: Held): void {
  if (held.get(id) === h) held.delete(id);
  if (h.timer) clearTimeout(h.timer);
  void h.client.then((c) => c.close()).catch(() => undefined);
}

/** What a connection depends on. Editing any of it means a new connection. */
const versionOf = (s: McpServer): string => JSON.stringify([s.transport, s.command, s.args, s.url, s.sealedSecrets]);

export async function withServer<T>(server: McpServer, fn: (client: Client) => Promise<T>): Promise<T> {
  const version = versionOf(server);
  let h = held.get(server.id);
  if (h && h.version !== version) {
    drop(server.id, h);
    h = undefined;
  }
  if (!h) {
    const fresh: Held = { version, client: connect(server), timer: null, users: 0 };
    h = fresh;
    held.set(server.id, fresh);
    fresh.client.then((c) => { c.onclose = () => { if (held.get(server.id) === fresh) held.delete(server.id); }; }, () => { if (held.get(server.id) === fresh) held.delete(server.id); });
  }
  const mine = h;
  if (mine.timer) clearTimeout(mine.timer);
  mine.timer = null;
  mine.users++;
  try {
    return await fn(await mine.client);
  } finally {
    mine.users--;
    if (!mine.users) {
      mine.timer = setTimeout(() => drop(server.id, mine), KEEP_MS);
      mine.timer.unref();
    }
  }
}

export function disconnect(id: string): void {
  const h = held.get(id);
  if (h) drop(id, h);
}

export async function disconnectAll(): Promise<void> {
  const all = [...held.entries()];
  for (const [id, h] of all) drop(id, h);
  await Promise.allSettled(all.map(([, h]) => h.client));
}

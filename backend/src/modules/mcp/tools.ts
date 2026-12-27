/** MCP tools as an agent sees them. */
import { createHash } from 'node:crypto';
import type { McpServer } from '@prisma/client';
import { z } from 'zod';
import prisma from '../../config/database';
import { fenceUntrusted } from '../agent-runtime/runtime/security/untrustedContent';
import type { ToolDefinition } from '../agent-runtime/runtime/tools/types';
import { CALL_TIMEOUT_MS, withServer } from './connection';
import { toolsOf, type McpTool } from './servers.service';

const MAX_RESULT = 20_000;
const MAX_LOGGED = 2_000;

/** Model APIs accept letters, digits, _ and -, at most 64 of them. */
export function toolName(slug: string, tool: string): string {
  const name = `mcp__${slug}__${tool}`.replace(/[^a-zA-Z0-9_-]/g, '_');
  return name.length <= 64 && name === `mcp__${slug}__${tool}` ? name : `${name.slice(0, 55)}_${createHash('sha256').update(tool).digest('hex').slice(0, 8)}`;
}

export interface AgentMcpTools {
  readonly tools: ToolDefinition[];
  has(name: string): boolean;
  needsApproval(name: string): boolean;
}

interface Caller {
  readonly agentId: string;
  readonly runId: string;
  /** The agent may only propose: it gets tools an admin marked as changing nothing. */
  readonly readOnly: boolean;
  readonly redact: (text: string) => string;
}

function textOf(result: { content?: unknown; structuredContent?: unknown }): string {
  const parts = Array.isArray(result.content) ? (result.content as { type: string; text?: string; resource?: { text?: string }; mimeType?: string }[]) : [];
  const text = parts.map((p) => (p.type === 'text' ? p.text ?? '' : p.type === 'resource' && p.resource?.text ? p.resource.text : `[${p.type}${p.mimeType ? ` ${p.mimeType}` : ''} not shown]`)).join('\n').trim();
  return text || (result.structuredContent !== undefined ? JSON.stringify(result.structuredContent) : '(no output)');
}

const short = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}… (${s.length - n} more characters)` : s);

function define(server: McpServer, tool: McpTool, name: string, caller: Caller): ToolDefinition {
  return {
    name,
    description: short(`[${server.name}] ${tool.description}`, 1_000),
    schema: z.record(z.string(), z.unknown()),
    parameters: tool.inputSchema,
    mutates: !tool.readOnly,
    async handler(args, ctx) {
      const sent = JSON.stringify(args);
      if (caller.redact(sent) !== sent || sent.includes('[lumey-redacted:')) throw new Error('refused: the arguments contain a secret, which must not leave this workspace.');
      const start = Date.now();
      const log = (ok: boolean, result: string) =>
        prisma.mcpToolCall.create({
          data: { organizationId: server.organizationId, serverId: server.id, runId: caller.runId, agentId: caller.agentId, tool: tool.name, arguments: short(sent, MAX_LOGGED), ok, result: short(caller.redact(result), MAX_LOGGED), durationMs: Date.now() - start },
        }).catch(() => undefined);
      try {
        // Read again: an admin may have switched it off, or the tool may have changed, since the run began.
        const now = await prisma.mcpServer.findUnique({ where: { id: server.id } });
        const current = now?.enabled ? toolsOf(now).find((t) => t.name === tool.name) : undefined;
        if (!now || !current?.enabled || current.fingerprint !== tool.fingerprint) throw new Error('This tool is no longer available.');
        const result = await withServer(now, (client) => client.callTool({ name: tool.name, arguments: args as Record<string, unknown> }, undefined, { timeout: CALL_TIMEOUT_MS, signal: ctx.signal }));
        const text = textOf(result as { content?: unknown; structuredContent?: unknown });
        await log(!result.isError, text);
        if (result.isError) throw new McpToolError(text);
        return { content: fenceUntrusted(`${server.name} ${tool.name}`, short(text, MAX_RESULT)) };
      } catch (err) {
        if (err instanceof McpToolError) throw new Error(fenceUntrusted(`${server.name} error`, short(err.message, 2_000)));
        const message = err instanceof Error ? err.message : String(err);
        await log(false, message);
        throw new Error(short(message, 500));
      }
    },
  };
}

class McpToolError extends Error {}

export async function mcpToolsForAgent(caller: Caller): Promise<AgentMcpTools> {
  const profile = await prisma.agentProfile?.findUnique({ where: { userId: caller.agentId }, select: { organizationId: true, mcpServerIds: true } });
  const servers = profile?.mcpServerIds.length ? await prisma.mcpServer.findMany({ where: { organizationId: profile.organizationId, id: { in: profile.mcpServerIds }, enabled: true } }) : [];
  const tools = new Map<string, { definition: ToolDefinition; approval: boolean }>();
  for (const server of servers) {
    for (const tool of toolsOf(server)) {
      if (!tool.enabled || (caller.readOnly && !tool.readOnly)) continue;
      const name = toolName(server.slug, tool.name);
      if (!tools.has(name)) tools.set(name, { definition: define(server, tool, name, caller), approval: tool.needsApproval });
    }
  }
  return { tools: [...tools.values()].map((t) => t.definition), has: (n) => tools.has(n), needsApproval: (n) => tools.get(n)?.approval ?? false };
}

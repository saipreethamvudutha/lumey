/**
 * Lumey as an MCP server: other AI clients can look at projects and put a team to work.
 *
 * Stateless on purpose: every request carries its key, so a revoked key stops at once.
 * Accepting work, approving actions and changing settings are not offered here at all;
 * those are for a person in the app.
 */
import { Router, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { User } from '@prisma/client';
import { z } from 'zod';
import prisma from '../../config/database';
import { logger, securityLogger } from '../../lib/logger';
import { AppError, ForbiddenError } from '../../utils/errors';
import { checkPermission } from '../../services/rbac.service';
import { createTask } from '../../services/task.service';
import { listAgents, listTeams } from '../team/roster';
import { assertProjectAccess } from '../team/missionAccess';
import { cancel, getMission, getMissionDiff, listMissions, startMission } from '../team/missions.service';
import { resolveKey, type Scope } from './accessKeys.service';

function build(user: User, scopes: readonly Scope[]): McpServer {
  const server = new McpServer({ name: 'lumey', version: '1.0.0' }, { instructions: 'Lumey runs a team of AI agents on software projects. Start with list_projects, then start_mission, then poll get_mission. A person reviews and accepts the result in Lumey.' });

  const tool = <S extends z.ZodRawShape>(
    name: string, scope: Scope, description: string, inputSchema: S,
    run: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>, permission?: string,
  ) => {
    if (!scopes.includes(scope)) return; // not even listed
    const handler = async (args: unknown): Promise<CallToolResult> => {
      try {
        if (permission && !(await checkPermission(user.role, permission))) throw new ForbiddenError('Your account is not allowed to do this.');
        return { content: [{ type: 'text', text: JSON.stringify(await run(args as z.infer<z.ZodObject<S>>), null, 2) }] };
      } catch (err) {
        if (!(err instanceof AppError)) logger.error({ err, tool: name }, '[mcp] a tool failed');
        return { isError: true, content: [{ type: 'text', text: err instanceof AppError ? err.message : 'Something went wrong in Lumey.' }] };
      }
    };
    server.registerTool(name, { description, inputSchema: inputSchema as z.ZodRawShape, annotations: { readOnlyHint: scope === 'read', openWorldHint: false } }, handler as never);
  };

  tool('list_projects', 'read', 'List the projects you can work on.', {}, async () => {
    const all = await checkPermission(user.role, 'project.view_all');
    return prisma.project.findMany({
      where: { organizationId: user.organizationId, ...(all ? {} : { members: { some: { userId: user.id } } }) },
      select: { id: true, name: true, slug: true }, orderBy: { updatedAt: 'desc' }, take: 50,
    });
  });
  tool('list_agents', 'read', 'List the agents, what each is good at, and what each is doing right now.', {}, async () =>
    (await listAgents(user.organizationId)).map((a) => ({ id: a.id, name: a.name, title: a.title, skills: a.skills, enabled: a.enabled, state: a.activity.state, doing: a.activity.headline })));
  tool('list_teams', 'read', 'List the agent teams.', {}, async () => listTeams(user.organizationId));
  tool('list_tasks', 'read', 'List the newest tasks of a project.', { projectId: z.string() }, async ({ projectId }) => {
    await assertProjectAccess(user, projectId);
    return prisma.task.findMany({ where: { projectId }, select: { id: true, title: true, status: true, updatedAt: true }, orderBy: { updatedAt: 'desc' }, take: 50 });
  });
  tool('list_missions', 'read', 'List recent missions.', { projectId: z.string().optional() }, async ({ projectId }) =>
    (await listMissions(user, { projectId, limit: 20 })).map((m) => ({ id: m.id, goal: m.goal, status: m.status, project: m.project.name, summary: m.summary, blockedReason: m.blockedReason })));
  tool('get_mission', 'read', 'See how a mission is going: its steps, test results, reviews and changed files.', { missionId: z.string() }, async ({ missionId }) => {
    const m = await getMission(user, missionId);
    const name = new Map((m.crew as unknown as { agentId: string; name: string }[]).map((c) => [c.agentId, c.name]));
    return {
      id: m.id, goal: m.goal, status: m.status, blockedReason: m.blockedReason, summary: m.summary, checks: m.checks, files: m.files, usage: m.usage, resultUrl: m.resultUrl,
      steps: m.steps.map((s) => ({ title: s.title, kind: s.kind, agent: name.get(s.agentId), status: s.status, report: s.result.report, verdict: s.result.verdict, issues: s.result.issues, error: s.error })),
    };
  });
  tool('get_mission_diff', 'read', 'Read the code changes of a mission.', { missionId: z.string(), file: z.string().max(500).optional() }, async ({ missionId, file }) => getMissionDiff(user, missionId, file));

  tool('create_task', 'write', 'Create a task on a project board. Nobody starts on it by itself.', { projectId: z.string(), title: z.string().min(1).max(200), description: z.string().max(20_000).optional() }, async (a) => {
    await assertProjectAccess(user, a.projectId);
    const t = await createTask(a.projectId, { title: a.title, description: a.description }, user.id, user.role);
    return { id: t.id, title: t.title, status: t.status };
  }, 'task.create');
  tool('start_mission', 'write', 'Put a team of agents to work on a goal. They plan, build, test and review; a person accepts the result in Lumey.', {
    projectId: z.string(), goal: z.string().min(5).max(8_000), teamId: z.string().optional(), approvePlan: z.boolean().optional().describe('Wait for a person to accept the plan first'),
  }, async (a) => {
    const m = await startMission(user, a);
    return { id: m.id, status: m.status };
  }, 'run.control');
  tool('cancel_mission', 'write', 'Stop a mission and all its agents.', { missionId: z.string() }, async ({ missionId }) => {
    await cancel(user, missionId);
    return { id: missionId, status: 'CANCELLED' };
  }, 'run.control');
  return server;
}

const refuse = (res: Response, status: number, message: string) => {
  if (status === 401) res.setHeader('WWW-Authenticate', 'Bearer');
  res.status(status).json({ jsonrpc: '2.0', error: { code: -32_000, message }, id: null });
};

export const mcpServerRouter = Router();
mcpServerRouter.use(rateLimit({ windowMs: 60_000, max: 120, standardHeaders: true, legacyHeaders: false }));
mcpServerRouter.post('/', async (req: Request, res: Response) => {
  try {
    const key = await resolveKey(/^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '');
    if (!key) {
      securityLogger.warn({ event: 'mcp_bad_key', ip: req.ip }, 'MCP request refused: no valid access key');
      return refuse(res, 401, 'A valid Lumey access key is needed.');
    }
    const server = build(key.user, key.scopes);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    logger.error({ err }, '[mcp] request failed');
    if (!res.headersSent) refuse(res, 500, 'Something went wrong in Lumey.');
  }
});
mcpServerRouter.all('/', (_req, res) => refuse(res, 405, 'Send requests with POST.'));

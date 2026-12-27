import { Router } from 'express';
import { AgentSpecialty } from '@prisma/client';
import { z } from 'zod';
import prisma from '../../config/database';
import type { ModuleManifest } from '../../kernel';
import { reply } from '../../lib/route';
import { authenticate } from '../../middleware/authenticate';
import { authorize } from '../../middleware/authorize';
import { requireHuman } from '../../middleware/requireHuman';
import { requireRoles } from '../../middleware/requireRoles';
import { validate } from '../../middleware/validate';
import type { RunTransitionedEvent } from '../agent-runtime/events';
import { CHARACTERS } from './lumeys';
import { missionEngine } from './missionEngine';
import * as missions from './missions.service';
import { createAgent, deleteTeam, getAgent, listAgents, listTeams, removeAgent, saveTeam, updateAgent } from './roster';

/** Tools an agent can be given. Anything else in a request is a mistake, not a new tool. */
export const AGENT_TOOLS = ['read_file', 'list_dir', 'grep', 'ask_human', 'write_file', 'edit_file', 'bash', 'run_tests', 'git_commit', 'open_pr', 'create_task', 'delegate'] as const;

const agentFields = z.object({
  name: z.string().trim().min(1).max(40),
  character: z.enum(CHARACTERS as [string, ...string[]]),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  title: z.string().trim().min(1).max(60),
  tagline: z.string().max(120),
  personality: z.string().max(2_000),
  specialty: z.enum(AgentSpecialty),
  skills: z.array(z.string().trim().min(1).max(40)).max(12),
  mcpServerIds: z.array(z.string()).max(20),
  policy: z.object({
    enabled: z.boolean(),
    allowedTools: z.array(z.enum(AGENT_TOOLS)),
    maxRunTokens: z.number().int().min(1_000).max(5_000_000).nullable(),
    maxRunSteps: z.number().int().min(1).max(200).nullable(),
    model: z.string().max(200).nullable(),
  }).partial().strict(),
});
const teamBody = z.object({ name: z.string().trim().min(1).max(60), description: z.string().max(300).optional(), memberIds: z.array(z.string()).min(1).max(12), leadId: z.string() }).strict();
const limits = { maxTokens: z.number().int().min(5_000).max(20_000_000).optional(), maxRuns: z.number().int().min(2).max(60).optional(), maxMinutes: z.number().int().min(2).max(1_440).optional() };
const missionBody = z.object({
  projectId: z.string(), goal: z.string().trim().min(5).max(8_000), teamId: z.string().optional(), memberIds: z.array(z.string()).min(1).max(12).optional(), leadId: z.string().optional(),
  taskId: z.string().optional(), approvePlan: z.boolean().optional(), ...limits,
}).strict();

const router = Router();
const staff = [authenticate, requireRoles('SUPER_ADMIN', 'ADMIN', 'PRODUCT_MANAGER', 'ENGINEER', 'TESTING')];
// What an agent may do is decided by a person with the top role, as in the existing policy routes.
const admin = [authenticate, requireHuman, requireRoles('SUPER_ADMIN')];
const control = [authenticate, requireHuman, authorize('run.control')];
const org = (req: { user?: { organizationId: string } }) => req.user!.organizationId;

router.get('/crew', staff, reply(async (req) => ({ agents: await listAgents(org(req)), teams: await listTeams(org(req)), tools: AGENT_TOOLS, characters: CHARACTERS })));
router.get('/crew/agents/:id', staff, reply(async (req) => {
  const agent = await getAgent(org(req), req.params.id);
  const steps = await prisma.missionStep.findMany({
    where: { agentId: agent.id, mission: { organizationId: org(req) } }, orderBy: { createdAt: 'desc' }, take: 10,
    select: { id: true, title: true, kind: true, status: true, endedAt: true, createdAt: true, mission: { select: { id: true, goal: true, projectId: true } } },
  });
  const visible = new Set((await missions.listMissions(req.user!, { limit: 100 })).map((m) => m.id));
  return { ...agent, recent: steps.filter((s) => visible.has(s.mission.id)) };
}));
router.post('/crew/agents', admin, validate(z.object({ body: agentFields.partial().extend({ name: agentFields.shape.name }).strict() })), reply((req) => createAgent(org(req), req.body, req.user!.id), 201));
router.patch('/crew/agents/:id', admin, validate(z.object({ body: agentFields.partial().strict() })), reply((req) => updateAgent(org(req), req.params.id, req.body, req.user!.id)));
router.delete('/crew/agents/:id', admin, reply((req) => removeAgent(org(req), req.params.id, req.user!.id)));
router.post('/crew/teams', control, validate(z.object({ body: teamBody })), reply((req) => saveTeam(org(req), null, req.body), 201));
router.put('/crew/teams/:id', control, validate(z.object({ body: teamBody })), reply((req) => saveTeam(org(req), req.params.id, req.body)));
router.delete('/crew/teams/:id', control, reply((req) => deleteTeam(org(req), req.params.id)));

router.get('/missions', staff, reply((req) => missions.listMissions(req.user!, { projectId: typeof req.query.projectId === 'string' ? req.query.projectId : undefined })));
router.post('/missions', control, validate(z.object({ body: missionBody })), reply((req) => missions.startMission(req.user!, req.body), 201));
router.get('/missions/:id', staff, reply((req) => missions.getMission(req.user!, req.params.id)));
router.get('/missions/:id/diff', staff, reply((req) => missions.getMissionDiff(req.user!, req.params.id, typeof req.query.file === 'string' ? req.query.file : undefined)));
router.post('/missions/:id/pause', control, reply((req) => missions.pause(req.user!, req.params.id)));
router.post('/missions/:id/resume', control, reply((req) => missions.resume(req.user!, req.params.id)));
router.post('/missions/:id/cancel', control, reply((req) => missions.cancel(req.user!, req.params.id)));
router.post('/missions/:id/accept-plan', control, reply((req) => missions.acceptPlan(req.user!, req.params.id)));
router.post('/missions/:id/retry', control, validate(z.object({ body: z.object(limits).strict() })), reply((req) => missions.retryMission(req.user!, req.params.id, req.body)));
router.post('/missions/:id/review-as-is', control, reply((req) => missions.reviewAsIs(req.user!, req.params.id)));
router.post('/missions/:id/decide', control, validate(z.object({ body: z.object({ decision: z.enum(['accept', 'changes', 'discard']), comment: z.string().max(4_000).optional() }).strict() })), reply((req) => missions.decide(req.user!, req.params.id, req.body.decision, req.body.comment)));

export const teamModule: ModuleManifest = {
  id: 'team', version: '1.0.0', dependsOn: ['agent-runtime'], routes: [{ path: '/api/v1', router }],
  init: ({ bus }) => {
    // A finished run is the usual reason a mission can move, so look at once instead of at the next tick.
    bus.subscribe<RunTransitionedEvent>('run.transitioned', async (event) => {
      const run = await prisma.agentRun.findUnique({ where: { id: event.runId }, select: { missionStep: { select: { missionId: true } } } });
      if (run?.missionStep) void missionEngine.kick(run.missionStep.missionId);
    });
  },
};

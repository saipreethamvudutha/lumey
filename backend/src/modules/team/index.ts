import { Router } from 'express';
import { AgentSpecialty, CardMoveSource } from '@prisma/client';
import { z } from 'zod';
import prisma from '../../config/database';
import type { ModuleManifest } from '../../kernel';
import { AGENT_TOOLS } from '../../lib/agentTools';
import { reply } from '../../lib/route';
import { authenticate } from '../../middleware/authenticate';
import { authorize } from '../../middleware/authorize';
import { requireHuman } from '../../middleware/requireHuman';
import { requireRoles } from '../../middleware/requireRoles';
import { validate } from '../../middleware/validate';
import { ValidationError } from '../../utils/errors';
import { getAgentDigest, markAgentsSeen } from '../../services/agentDigest.service';
import { listMoves } from '../../services/cardMoves';
import { modelChoices, rulesOverModelChoice } from '../agent-runtime/modelChoice';
import { approveSuggestion, dismissSuggestion, listSuggestions } from '../agent-runtime/agentLearning';
import type { RunTransitionedEvent } from '../agent-runtime/events';
import { CHARACTERS } from './lumeys';
import { missionEngine } from './missionEngine';
import * as missions from './missions.service';
import { addLineComment, removeLineComment, settleLineComment } from './lineComments';
import { handBack, listTakeoverFiles, readTakeoverFile, takeOver, writeTakeoverFile } from './takeover';
import { createAgent, deleteTeam, getAgent, getOversight, listAgents, listOverseers, listTeams, removeAgent, saveTeam, setAgentSettings, setOwner, updateAgent } from './roster';


const modelRef = z.object({ tier: z.enum(['LOCAL', 'SELF_HOSTED', 'FRONTIER']), name: z.string().trim().min(1).max(200) }).strict();
const settingsBody = z.object({ model: modelRef.nullable(), skillIds: z.array(z.string()).max(6), canMoveCards: z.boolean(), autonomous: z.boolean(), enabled: z.boolean() }).partial().strict();
const movesQuery = z.object({
  projectId: z.string(), actorId: z.string(), overseerId: z.string(), by: z.enum(['HUMAN', 'AGENT']), source: z.enum(CardMoveSource), after: z.string(), limit: z.coerce.number().int().min(1).max(200),
}).partial();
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
    modelTier: z.enum(['LOCAL', 'SELF_HOSTED', 'FRONTIER']).nullable(),
    canMoveCards: z.boolean(),
    autonomous: z.boolean(),
    maxDailyTokens: z.number().int().min(1_000).max(100_000_000).nullable(),
  }).partial().strict(),
});
const teamBody = z.object({ name: z.string().trim().min(1).max(60), description: z.string().max(300).optional(), memberIds: z.array(z.string()).min(1).max(12), leadId: z.string() }).strict();
const limits = { maxTokens: z.number().int().min(5_000).max(20_000_000).optional(), maxRuns: z.number().int().min(2).max(60).optional(), maxMinutes: z.number().int().min(2).max(1_440).optional() };
const missionBody = z.object({
  projectId: z.string(), goal: z.string().trim().min(5).max(8_000), teamId: z.string().optional(), memberIds: z.array(z.string()).min(1).max(12).optional(), leadId: z.string().optional(),
  taskId: z.string().optional(), approvePlan: z.boolean().optional(), model: modelRef.optional(), ...limits,
}).strict();

const router = Router();
const staff = [authenticate, requireRoles('SUPER_ADMIN', 'ADMIN', 'PRODUCT_MANAGER', 'ENGINEER', 'TESTING')];
// What an agent may do is decided by a person with the top role, as in the existing policy routes.
const admin = [authenticate, requireHuman, requireRoles('SUPER_ADMIN')];
const control = [authenticate, requireHuman, authorize('run.control')];
// Not a role's right but the overseer's: the service checks whose agent it is.
const person = [...staff, requireHuman];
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
router.get('/crew/overseers', admin, reply((req) => listOverseers(org(req))));
router.put('/crew/agents/:id/owner', admin, validate(z.object({ body: z.object({ ownerId: z.string().nullable() }).strict() })), reply((req) => setOwner(org(req), req.params.id, req.body.ownerId, req.user!.id)));
// The overseer's own controls. The service decides which of them they may turn up.
router.patch('/crew/agents/:id/settings', person, validate(z.object({ body: settingsBody })), reply((req) => setAgentSettings(req.user!, req.params.id, req.body)));
router.get('/crew/models', staff, reply((req) => modelChoices(req.user!)));
// Rules that decide the model before the person's own choice does.
router.get('/crew/model-rules', staff, reply((req) => {
  const q = z.object({ projectId: z.string(), taskId: z.string(), agentIds: z.string().max(1_000).transform((v) => v.split(',').filter(Boolean)) }).partial().safeParse(req.query);
  if (!q.success) throw new ValidationError('That is not a question this list knows.');
  return rulesOverModelChoice(org(req), q.data);
}));
router.get('/oversight', staff, reply((req) => getOversight(req.user!)));
// What the agents did while this person was away. Reading it changes nothing; "seen" is its own call.
router.get('/oversight/digest', staff, reply((req) => {
  const q = z.object({ since: z.coerce.date().optional(), scope: z.enum(['mine', 'all']).default('all') }).safeParse(req.query);
  if (!q.success) throw new ValidationError('Give a date to start from.');
  return getAgentDigest(req.user!, { since: q.data.since, mineOnly: q.data.scope === 'mine' });
}));
router.post('/oversight/seen', staff, validate(z.object({ body: z.object({ until: z.coerce.date() }).strict() })), reply((req) => markAgentsSeen(req.user!, new Date(req.body.until))));
router.get('/card-moves', staff, reply((req) => {
  const q = movesQuery.safeParse(req.query);
  if (!q.success) throw new ValidationError('That is not a filter this list knows.');
  return listMoves(req.user!, q.data);
}));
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
router.post('/missions/:id/retry', control, validate(z.object({ body: z.object({ ...limits, model: modelRef.nullable().optional() }).strict() })), reply((req) => missions.retryMission(req.user!, req.params.id, req.body)));
router.post('/missions/:id/review-as-is', control, reply((req) => missions.reviewAsIs(req.user!, req.params.id)));
router.post('/missions/:id/decide', control, validate(z.object({ body: z.object({ decision: z.enum(['accept', 'changes', 'discard']), comment: z.string().max(4_000).optional() }).strict() })), reply((req) => missions.decide(req.user!, req.params.id, req.body.decision, req.body.comment)));

// A person does the hard part themselves, then the team goes on from there.
router.post('/missions/:id/take-over', control, reply((req) => takeOver(req.user!, req.params.id)));
router.post('/missions/:id/hand-back', control, validate(z.object({ body: z.object({ note: z.string().max(4_000).optional(), finished: z.array(z.string().max(100)).max(50).optional() }).strict() })), reply((req) => handBack(req.user!, req.params.id, req.body)));
router.get('/missions/:id/files', control, reply((req) => listTakeoverFiles(req.user!, req.params.id)));
router.get('/missions/:id/file', control, reply((req) => readTakeoverFile(req.user!, req.params.id, typeof req.query.path === 'string' ? req.query.path : '')));
router.put('/missions/:id/file', control, validate(z.object({ body: z.object({ path: z.string().min(1).max(1_000), content: z.string().max(500_000).nullable(), version: z.string().max(64).nullable() }).strict() })), reply((req) => writeTakeoverFile(req.user!, req.params.id, req.body)));

router.post('/missions/:id/comments', control, validate(z.object({ body: z.object({ path: z.string().min(1).max(1_000), line: z.number().int().min(1).max(1_000_000), oldSide: z.boolean().optional(), body: z.string().trim().min(1).max(2_000) }).strict() })), reply((req) => addLineComment(req.user!, req.params.id, req.body), 201));
router.delete('/missions/:id/comments/:commentId', control, reply((req) => removeLineComment(req.user!, req.params.id, req.params.commentId)));
router.patch('/missions/:id/comments/:commentId', control, validate(z.object({ body: z.object({ settled: z.boolean() }).strict() })), reply((req) => settleLineComment(req.user!, req.params.id, req.params.commentId, req.body.settled)));

// Skills drafted from corrections. The service checks that this person oversees the agent.
router.get('/skill-suggestions', person, reply((req) => listSuggestions(req.user!)));
router.post('/skill-suggestions/:id/approve', person, validate(z.object({ body: z.object({ name: z.string().trim().min(1).max(80), persona: z.string().trim().min(1).max(8_000), addToSkillId: z.guid().optional() }).strict() })), reply((req) => approveSuggestion(req.user!, req.params.id, req.body)));
router.post('/skill-suggestions/:id/dismiss', person, reply((req) => dismissSuggestion(req.user!, req.params.id)));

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

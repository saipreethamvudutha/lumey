import { z } from 'zod';
import { registry, successEnvelope } from './registry';

/** OpenAPI spec for people overseeing agents: who, what moved, what happened and how well. */
const MoveSchema = z.object({
  id: z.string(), taskId: z.string(), fromStatus: z.string().nullable(), toStatus: z.string(), changedAt: z.string(),
  task: z.object({ id: z.string(), title: z.string(), taskNumber: z.number().int(), projectId: z.string(), projectName: z.string() }),
  actor: z.object({ id: z.string(), name: z.string(), type: z.enum(['HUMAN', 'AGENT']) }).nullable().openapi({ description: 'null when an agent did it and the caller may not see agents' }),
  overseer: z.object({ id: z.string(), name: z.string() }).nullable(), source: z.string().nullable(), reason: z.string().nullable(), runId: z.string().nullable(), missionId: z.string().nullable(),
}).openapi('CardMove');
const CountsSchema = z.object({ runs: z.number().int(), delivered: z.number().int(), failed: z.number().int(), stillGoing: z.number().int(), tokens: z.number().int(), files: z.number().int(), moves: z.number().int(), waiting: z.number().int() });
const ModelRef = z.object({ tier: z.enum(['LOCAL', 'SELF_HOSTED', 'FRONTIER']), name: z.string() });
const open = z.object({}).passthrough();
const id = z.object({ id: z.string() });

function path(method: 'get' | 'post' | 'put' | 'patch', url: string, summary: string, data: z.ZodType, request: { params?: z.ZodObject; query?: z.ZodObject; body?: z.ZodType } = {}) {
  registry.registerPath({
    method, path: url, tags: ['Oversight'], summary, security: [{ BearerAuth: [] }],
    request: { ...(request.params ? { params: request.params } : {}), ...(request.query ? { query: request.query } : {}), ...(request.body ? { body: { content: { 'application/json': { schema: request.body } } } } : {}) },
    responses: { 200: { description: 'OK', content: { 'application/json': { schema: successEnvelope(data) } } }, 401: { description: 'Not signed in' }, 403: { description: 'Not allowed' } },
  });
}

path('get', '/oversight', 'The agents you oversee, what they need and what they moved', open);
path('get', '/oversight/digest', 'Everything agents did since you last looked', z.object({ since: z.string(), until: z.string(), lastLooked: z.string().nullable(), totals: CountsSchema, capped: z.boolean() }).passthrough(), { query: z.object({ since: z.string().optional(), scope: z.enum(['mine', 'all']).optional() }) });
path('post', '/oversight/seen', 'Mark the digest as read up to a moment', z.object({ agentsSeenAt: z.string() }), { body: z.object({ until: z.string() }) });
path('get', '/card-moves', 'The board log, newest first', z.object({ moves: z.array(MoveSchema), next: z.string().nullable() }), { query: z.object({ projectId: z.string(), actorId: z.string(), overseerId: z.string(), by: z.enum(['HUMAN', 'AGENT']), source: z.string(), after: z.string(), limit: z.string() }).partial() });
path('get', '/tasks/{id}/moves', 'The whole path of one card, oldest first', z.array(MoveSchema), { params: id });
path('get', '/crew/models', 'Models the caller may choose, with the reason for those they may not', z.array(ModelRef.extend({ hosted: z.boolean(), isDefault: z.boolean(), fit: z.string().nullable(), refused: z.string().nullable() })));
path('get', '/crew/model-rules', 'Gateway rules that decide the model before a person\'s own choice does', z.array(z.object({ name: z.string(), tier: z.enum(['LOCAL', 'SELF_HOSTED', 'FRONTIER']), model: z.string().nullable(), onlyFor: z.string().nullable() })), { query: z.object({ projectId: z.string(), taskId: z.string(), agentIds: z.string() }).partial() });
path('put', '/crew/agents/{id}/owner', 'Choose who oversees an agent (super admin)', open, { params: id, body: z.object({ ownerId: z.string().nullable() }) });
path('patch', '/crew/agents/{id}/settings', 'Change an agent you oversee', open, { params: id, body: z.object({ model: ModelRef.nullable(), skillIds: z.array(z.string()).max(6), canMoveCards: z.boolean(), autonomous: z.boolean(), enabled: z.boolean() }).partial() });
path('get', '/observability/agents', 'How each agent and model is doing, with advice', open, { query: z.object({ days: z.string().optional() }) });
path('get', '/observability/agents/{id}/runs', 'The latest runs of one agent, step by step', z.array(open), { params: id });
path('get', '/agent-skills/{id}/versions', 'Every version of a skill', z.array(open), { params: id });

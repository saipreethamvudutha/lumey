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

function path(method: 'get' | 'post' | 'put' | 'patch' | 'delete', url: string, summary: string, data: z.ZodType, request: { params?: z.ZodObject; query?: z.ZodObject; body?: z.ZodType } = {}) {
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

// ─── Taking a mission over, and comments on its lines ───
const text = z.string();
path('post', '/missions/{id}/take-over', 'Stop the agents and get their work on a branch of your own', z.object({ dir: text.nullable(), notes: z.array(text) }), { params: id });
path('post', '/missions/{id}/hand-back', 'Give the work back; the agents carry on from your changes', z.object({ files: z.array(text), sha: text }), { params: id, body: z.object({ note: text.max(4_000), finished: z.array(text) }).partial() });
path('get', '/missions/{id}/files', 'The files of a mission you took over', z.object({ files: z.array(z.object({ path: text, changed: z.boolean() })), deleted: z.array(text), cut: z.boolean() }), { params: id });
path('get', '/missions/{id}/file', 'Read one of them', z.object({ path: text, content: text, version: text }), { params: id, query: z.object({ path: text }) });
path('put', '/missions/{id}/file', 'Save one: content null deletes it, version null creates it. 409 when it changed since that version', z.object({ path: text, version: text.nullable() }), { params: id, body: z.object({ path: text, content: text.nullable(), version: text.nullable() }) });
path('post', '/missions/{id}/comments', 'Comment on a changed line. The team gets it when you ask for changes', open, { params: id, body: z.object({ path: text, line: z.number().int(), oldSide: z.boolean().optional(), body: text }) });
path('patch', '/missions/{id}/comments/{commentId}', 'Mark a comment as settled, or open it again', open, { params: id.extend({ commentId: text }), body: z.object({ settled: z.boolean() }) });
path('delete', '/missions/{id}/comments/{commentId}', 'Delete a comment that was not sent yet', open, { params: id.extend({ commentId: text }) });

// ─── Skills drafted from corrections ───
path('get', '/skill-suggestions', 'Skills drafted from corrections, waiting for the overseer', z.array(open));
path('post', '/skill-suggestions/{id}/approve', 'Teach it to the agent, as a new skill or as a rule in one that exists', z.object({ skillId: text }), { params: id, body: z.object({ name: text, persona: text, addToSkillId: text.optional() }) });
path('post', '/skill-suggestions/{id}/dismiss', 'Say no to it', open, { params: id });

// ─── Alerts outside Lumey ───
const kind = z.object({ kind: z.enum(['email', 'slack']) });
path('get', '/alerts/channels', 'Email and Slack as set up here (super admin). Passwords and tokens are never returned', z.array(open));
path('put', '/alerts/channels/{kind}', 'Set one up (super admin)', open, { params: kind, body: z.object({ enabled: z.boolean(), includeDetails: z.boolean(), secret: text, appToken: text.nullable(), mail: z.object({ host: text, port: z.number().int(), security: z.enum(['tls', 'starttls', 'none']), user: text.nullable(), from: text }) }).partial() });
path('delete', '/alerts/channels/{kind}', 'Remove one with its secrets (super admin)', open, { params: kind });
path('post', '/alerts/channels/{kind}/test', 'Send yourself a test (super admin)', z.object({ sentTo: text }), { params: kind });
path('get', '/alerts/me', 'How and when Lumey reaches you', open);
path('put', '/alerts/me', 'Change that', open, { body: z.object({ email: z.boolean(), slack: z.boolean(), types: z.array(text), afterMinutes: z.number().int().min(0).max(240) }) });

// ─── Further connections, limits and usage ───
path('post', '/gateway/connections', 'Add a second provider or server (super admin)', open, { body: open });
path('put', '/gateway/connections/{id}', 'Change one (super admin)', open, { params: id, body: open });
path('delete', '/gateway/connections/{id}', 'Remove one with its key (super admin)', open, { params: id });
path('post', '/gateway/connections/{id}/check', 'Ask it whether it works (super admin)', open, { params: id });
path('get', '/gateway/limits', 'Limits, with what is used of them', z.array(open));
path('put', '/gateway/limits', 'Set the limit of a project, team, person, agent or everybody (super admin)', open, { body: z.object({ scope: z.enum(['ORGANIZATION', 'PROJECT', 'TEAM', 'PERSON', 'AGENT']), scopeId: text.optional(), monthlyUsdMicros: z.number().int().nullable(), monthlyTokens: z.number().int().nullable(), requestsPerMinute: z.number().int().nullable(), tokensPerMinute: z.number().int().nullable(), enabled: z.boolean() }).partial().required({ scope: true }) });
path('delete', '/gateway/limits/{id}', 'Remove a limit (super admin)', open, { params: id });
path('get', '/gateway/usage', 'Who used what', z.array(z.object({ id: text.nullable(), name: text, requests: z.number().int(), tokens: z.number().int(), usdMicros: z.number().int() })), { query: z.object({ by: z.enum(['PROJECT', 'TEAM', 'PERSON', 'AGENT']), days: text.optional() }) });

import { Router } from 'express';
import { z } from 'zod';
import type { ModuleManifest } from '../../kernel';
import { reply } from '../../lib/route';
import { authenticate } from '../../middleware/authenticate';
import { requireHuman } from '../../middleware/requireHuman';
import { requireRoles } from '../../middleware/requireRoles';
import { validate } from '../../middleware/validate';
import { createKey, listKeys, revokeKey, SCOPES } from './accessKeys.service';
import { stdioAllowed } from './connection';
import { checkServer, listCalls, listServers, removeServer, saveServer, setTool } from './servers.service';

const serverBody = z.object({
  name: z.string().trim().min(1).max(60),
  description: z.string().max(500).optional(),
  transport: z.enum(['STDIO', 'HTTP']),
  command: z.string().max(500).optional(),
  args: z.array(z.string().max(2_000)).max(50).optional(),
  url: z.string().max(2_000).optional(),
  secrets: z.record(z.string().regex(/^[A-Za-z0-9_-]{1,100}$/), z.string().max(8_000).regex(/^[^\r\n\0]*$/).nullable()).optional(),
  enabled: z.boolean().optional(),
}).strict();
const toolBody = z.object({ name: z.string().min(1), enabled: z.boolean().optional(), needsApproval: z.boolean().optional(), readOnly: z.boolean().optional() }).strict();
const keyBody = z.object({ name: z.string().trim().min(1).max(60), scopes: z.array(z.enum(SCOPES)).min(1), days: z.number().int().min(1).max(365).default(90) }).strict();

const router = Router();
// Adding a local server means choosing a program that runs on this computer, so it takes the highest role.
const admin = [authenticate, requireHuman, requireRoles('SUPER_ADMIN')];
const staff = [authenticate, requireHuman, requireRoles('SUPER_ADMIN', 'ADMIN', 'PRODUCT_MANAGER', 'ENGINEER', 'TESTING')];
const org = (req: { user?: { organizationId: string } }) => req.user!.organizationId;

router.get('/mcp/servers', staff, reply(async (req) => ({ stdioAllowed: stdioAllowed(), servers: await listServers(org(req)) })));
router.post('/mcp/servers', admin, validate(z.object({ body: serverBody })), reply(async (req) => {
  const s = await saveServer(org(req), null, req.body);
  return checkServer(org(req), s.id);
}, 201));
router.put('/mcp/servers/:id', admin, validate(z.object({ body: serverBody })), reply((req) => saveServer(org(req), req.params.id, req.body)));
router.delete('/mcp/servers/:id', admin, reply((req) => removeServer(org(req), req.params.id)));
router.post('/mcp/servers/:id/check', admin, reply((req) => checkServer(org(req), req.params.id)));
router.patch('/mcp/servers/:id/tools', admin, validate(z.object({ body: toolBody })), reply((req) => {
  const { name, ...choice } = req.body as z.infer<typeof toolBody>;
  return setTool(org(req), req.params.id, name, choice);
}));
router.get('/mcp/calls', admin, reply((req) => listCalls(org(req), { serverId: typeof req.query.serverId === 'string' ? req.query.serverId : undefined })));

router.get('/mcp/keys', staff, reply((req) => listKeys(req.user!.id)));
router.post('/mcp/keys', staff, validate(z.object({ body: keyBody })), reply((req) => createKey(req.user!, req.body), 201));
router.delete('/mcp/keys/:id', staff, reply((req) => revokeKey(req.user!.id, req.params.id)));

export const mcpModule: ModuleManifest = { id: 'mcp', version: '1.0.0', dependsOn: ['agent-runtime'], routes: [{ path: '/api/v1', router }] };

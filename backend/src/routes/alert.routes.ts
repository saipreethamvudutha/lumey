import { Router } from 'express';
import { AlertChannelKind } from '@prisma/client';
import { z } from 'zod';
import { reply } from '../lib/route';
import { authenticate } from '../middleware/authenticate';
import { requireHuman } from '../middleware/requireHuman';
import { requireRoles } from '../middleware/requireRoles';
import { validate } from '../middleware/validate';
import { NotFoundError } from '../utils/errors';
import { listChannels, myAlerts, removeChannel, saveChannel, saveMyAlerts, testChannel } from '../services/alert.service';

const router = Router();
const me = [authenticate, requireHuman];
const owner = [authenticate, requireHuman, requireRoles('SUPER_ADMIN')];

const kindOf = (v: string): AlertChannelKind => {
  const kind = v.toUpperCase();
  if (kind !== 'EMAIL' && kind !== 'SLACK') throw new NotFoundError('Channel');
  return kind;
};
const channel = z.object({
  enabled: z.boolean(), includeDetails: z.boolean(), secret: z.string().min(1).max(1_000), appToken: z.string().min(1).max(1_000).nullable(),
  mail: z.object({
    host: z.string().trim().regex(/^[A-Za-z0-9.:-]+$/, 'must be a host name').max(253), port: z.number().int().min(1).max(65_535), security: z.enum(['tls', 'starttls', 'none']),
    user: z.string().trim().min(1).max(200).nullable(), from: z.string().trim().max(254),
  }).strict(),
}).partial().strict();

// What the organization uses to reach people. Its passwords and tokens are written, never read back.
router.get('/alerts/channels', owner, reply((req) => listChannels(req.user!.organizationId)));
router.put('/alerts/channels/:kind', owner, validate(z.object({ body: channel })), reply((req) => saveChannel(req.user!, kindOf(req.params.kind), req.body)));
router.delete('/alerts/channels/:kind', owner, reply((req) => removeChannel(req.user!, kindOf(req.params.kind))));
router.post('/alerts/channels/:kind/test', owner, reply((req) => testChannel(req.user!, kindOf(req.params.kind))));

// What one person wants to hear about.
router.get('/alerts/me', me, reply((req) => myAlerts(req.user!)));
router.put('/alerts/me', me, validate(z.object({ body: z.object({ email: z.boolean(), slack: z.boolean(), types: z.array(z.string().max(60)).max(60), afterMinutes: z.number().int().min(0).max(240) }).strict() })), reply((req) => saveMyAlerts(req.user!, req.body)));

export default router;

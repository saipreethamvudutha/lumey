import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { authorize } from '../../middleware/authorize';
import { z } from 'zod';
import { reply } from '../../lib/route';
import { requireHuman } from '../../middleware/requireHuman';
import { requireRoles } from '../../middleware/requireRoles';
import { validate } from '../../middleware/validate';
import { envWithOrgProviders, upsertProviderConfig } from '../../services/modelProviderConfig.service';
import { ValidationError } from '../../utils/errors';
import { cancelPull, localModels, startPull } from './localModels';
import * as handler from './models.handler';

const router = Router();

// Model provider config is deployment infra — admin-only (portfolio view). The
// payload carries no secrets, so a read is safe for any admin.
router.get('/models/providers', authenticate, authorize('analytics.view_portfolio'), handler.listModelProvidersHandler);
router.post('/models/providers/:id/check', authenticate, authorize('analytics.view_portfolio'), handler.checkModelProviderHandler);

// Setting up a model on this computer. Looking is for admins; downloading and choosing take the top role.
const setup = [authenticate, requireHuman, requireRoles('SUPER_ADMIN'), validate(z.object({ body: z.object({ name: z.string().min(1).max(200) }).strict() }))];
router.get('/models/local', authenticate, authorize('analytics.view_portfolio'), reply(async (req) => localModels(await envWithOrgProviders(req.user!.organizationId))));
router.post('/models/local/pull', setup, reply(async (req) => startPull(req.body.name, await envWithOrgProviders(req.user!.organizationId)), 202));
router.post('/models/local/cancel', setup, reply(async (req) => cancelPull(req.body.name)));
router.post('/models/local/use', setup, reply(async (req) => {
  const { organizationId } = req.user!;
  const local = await localModels(await envWithOrgProviders(organizationId));
  const model = local.installed.find((m) => m.name === req.body.name);
  if (!model) throw new ValidationError('That model is not installed.');
  if (model.supportsTools === false) throw new ValidationError('That model cannot call tools, so agents cannot work with it.');
  await upsertProviderConfig(organizationId, 'LOCAL', { model: model.name, baseUrl: `${local.ollama.url}/v1`, enabled: true });
}));

export default router;

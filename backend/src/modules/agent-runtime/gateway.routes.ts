import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { authorize } from '../../middleware/authorize';
import { requireRoles } from '../../middleware/requireRoles';
import { validate } from '../../middleware/validate';
import { requireHuman } from '../../middleware/requireHuman';
import { addConnectionSchema, saveLimitSchema, updateConnectionSchema, usageBySchema, createRoutePolicySchema, updateRoutePolicySchema, gatewayWindowSchema, apiFallbackSchema } from '../../validators/gateway.schema';
import * as handler from './gateway.handler';

const router = Router();

// Reads follow the models/fleet convention (portfolio-level operations view);
// writes are SUPER_ADMIN — routing is a cost + sovereignty control.
router.get('/gateway/route-policies', authenticate, authorize('analytics.view_portfolio'), handler.listRoutePoliciesHandler);
router.post('/gateway/route-policies', authenticate, requireRoles('SUPER_ADMIN'), validate(createRoutePolicySchema), handler.createRoutePolicyHandler);
router.patch('/gateway/route-policies/:id', authenticate, requireRoles('SUPER_ADMIN'), validate(updateRoutePolicySchema), handler.updateRoutePolicyHandler);
router.delete('/gateway/route-policies/:id', authenticate, requireRoles('SUPER_ADMIN'), handler.deleteRoutePolicyHandler);

// Provider connections: reads follow the ops view; writes are SUPER_ADMIN —
// endpoints + credentials are a sovereignty control like routing itself.
router.get('/gateway/providers', authenticate, authorize('analytics.view_portfolio'), handler.listProviderConfigsHandler);
router.put('/gateway/providers/:kind', authenticate, requireRoles('SUPER_ADMIN'), handler.upsertProviderConfigHandler);
router.delete('/gateway/providers/:kind', authenticate, requireRoles('SUPER_ADMIN'), handler.deleteProviderConfigHandler);

// Further connections of a tier, such as a second paid provider.
const owner = [authenticate, requireHuman, requireRoles('SUPER_ADMIN')];
router.post('/gateway/connections', owner, validate(addConnectionSchema), handler.addConnectionHandler);
router.put('/gateway/connections/:id', owner, validate(updateConnectionSchema), handler.updateConnectionHandler);
router.delete('/gateway/connections/:id', owner, handler.removeConnectionHandler);
router.post('/gateway/connections/:id/check', owner, handler.checkConnectionHandler);

// How much each part of the organization may use, and what it did use.
router.get('/gateway/limits', authenticate, authorize('analytics.view_portfolio'), handler.listLimitsHandler);
router.put('/gateway/limits', owner, validate(saveLimitSchema), handler.saveLimitHandler);
router.delete('/gateway/limits/:id', owner, handler.removeLimitHandler);
router.get('/gateway/usage', authenticate, authorize('analytics.view_portfolio'), validate(usageBySchema), handler.usageByHandler);

// Whether a stuck local run may continue on the hosted API model (code leaves the network).
router.get('/gateway/api-fallback', authenticate, authorize('analytics.view_portfolio'), handler.getApiFallbackHandler);
router.put('/gateway/api-fallback', authenticate, requireRoles('SUPER_ADMIN'), validate(apiFallbackSchema), handler.setApiFallbackHandler);

router.get('/gateway/requests', authenticate, authorize('analytics.view_portfolio'), validate(gatewayWindowSchema), handler.listGatewayRequestsHandler);
router.get('/gateway/summary', authenticate, authorize('analytics.view_portfolio'), validate(gatewayWindowSchema), handler.gatewaySummaryHandler);

export default router;

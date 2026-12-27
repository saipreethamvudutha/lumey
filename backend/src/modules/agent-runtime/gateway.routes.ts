import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { authorize } from '../../middleware/authorize';
import { requireRoles } from '../../middleware/requireRoles';
import { validate } from '../../middleware/validate';
import { createRoutePolicySchema, updateRoutePolicySchema, gatewayWindowSchema, apiFallbackSchema } from '../../validators/gateway.schema';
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

// Whether a stuck local run may continue on the hosted API model (code leaves the network).
router.get('/gateway/api-fallback', authenticate, authorize('analytics.view_portfolio'), handler.getApiFallbackHandler);
router.put('/gateway/api-fallback', authenticate, requireRoles('SUPER_ADMIN'), validate(apiFallbackSchema), handler.setApiFallbackHandler);

router.get('/gateway/requests', authenticate, authorize('analytics.view_portfolio'), validate(gatewayWindowSchema), handler.listGatewayRequestsHandler);
router.get('/gateway/summary', authenticate, authorize('analytics.view_portfolio'), validate(gatewayWindowSchema), handler.gatewaySummaryHandler);

export default router;

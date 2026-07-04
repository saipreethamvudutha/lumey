import { Router } from 'express';
import { authenticate } from '../middleware/authenticate';
import { requireRoles } from '../middleware/requireRoles';
import { validate } from '../middleware/validate';
import { updateOrganizationSchema, setEntitlementSchema } from '../validators/organization.schema';
import * as handler from '../handlers/organization.handler';

const router = Router();

// The caller's own organization — read is open to any authenticated member
// (the shell shows the org name); mutation is SUPER_ADMIN-only. There is no
// :id form on purpose — tenant context comes from the session, never the URL.
router.get('/', authenticate, handler.getMyOrganizationHandler);
router.patch('/', authenticate, requireRoles('SUPER_ADMIN'), validate(updateOrganizationSchema), handler.updateOrganizationHandler);
router.get('/entitlements', authenticate, requireRoles('SUPER_ADMIN'), handler.listEntitlementsHandler);
router.put('/entitlements/:moduleKey', authenticate, requireRoles('SUPER_ADMIN'), validate(setEntitlementSchema), handler.setEntitlementHandler);

export default router;

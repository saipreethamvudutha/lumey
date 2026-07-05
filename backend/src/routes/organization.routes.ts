import { Router } from 'express';
import { authenticate } from '../middleware/authenticate';
import { requireRoles } from '../middleware/requireRoles';
import { validate } from '../middleware/validate';
import { updateOrganizationSchema, setEntitlementSchema, createIdpSchema, updateIdpSchema } from '../validators/organization.schema';
import * as handler from '../handlers/organization.handler';

const router = Router();

// The caller's own organization — read is open to any authenticated member
// (the shell shows the org name); mutation is SUPER_ADMIN-only. There is no
// :id form on purpose — tenant context comes from the session, never the URL.
router.get('/', authenticate, handler.getMyOrganizationHandler);
router.patch('/', authenticate, requireRoles('SUPER_ADMIN'), validate(updateOrganizationSchema), handler.updateOrganizationHandler);
router.get('/entitlements', authenticate, requireRoles('SUPER_ADMIN'), handler.listEntitlementsHandler);
router.put('/entitlements/:moduleKey', authenticate, requireRoles('SUPER_ADMIN'), validate(setEntitlementSchema), handler.setEntitlementHandler);

// Receipt signing keys (PR4) — the keyring behind run-receipt digests.
// SUPER_ADMIN only: rotation is a security-posture action. Rows are metadata
// (kid/status/timestamps) — key material never exists at rest.
// KNOWN LIMITATION (single-org posture): the keyring is SERVER-WIDE — keys
// derive from the server master secret, not per-org. In a multi-org
// deployment a SUPER_ADMIN's rotation affects every org (harmless to
// history, but a shared control). Per-org keyrings need an organizationId
// on ReceiptSigningKey + an org-aware issue path — tracked for the
// multi-tenancy hardening pass.
router.get('/receipt-keys', authenticate, requireRoles('SUPER_ADMIN'), handler.listReceiptKeysHandler);
router.post('/receipt-keys/rotate', authenticate, requireRoles('SUPER_ADMIN'), handler.rotateReceiptKeyHandler);

// Identity providers (PR2) — the org's SSO configuration. SUPER_ADMIN only;
// reads too (issuer/clientId/domains are auth-surface configuration).
router.get('/identity-providers', authenticate, requireRoles('SUPER_ADMIN'), handler.listIdpsHandler);
router.post('/identity-providers', authenticate, requireRoles('SUPER_ADMIN'), validate(createIdpSchema), handler.createIdpHandler);
router.patch('/identity-providers/:id', authenticate, requireRoles('SUPER_ADMIN'), validate(updateIdpSchema), handler.updateIdpHandler);
router.delete('/identity-providers/:id', authenticate, requireRoles('SUPER_ADMIN'), handler.deleteIdpHandler);

export default router;

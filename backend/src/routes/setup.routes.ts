/**
 * GET /api/v1/setup/readiness — the first-run checklist.
 *
 * Authenticated but NOT permission-gated: every member of an org should be able
 * to see why agents cannot run yet. The response is a provisioning summary —
 * which tiers are configured, whether an agent exists, whether a repo is
 * connected, which sandbox is in force — and deliberately carries no secrets:
 * `listModelProviders` already redacts endpoints to scheme+host+path, and no
 * key, token, or credential is included at any point.
 */
import { Router } from 'express';
import { authenticate } from '../middleware/authenticate';
import { readinessHandler } from '../handlers/setup.handler';

const router = Router();

router.get('/setup/readiness', authenticate, readinessHandler);

export default router;

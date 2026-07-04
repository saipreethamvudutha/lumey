/**
 * SCIM 2.0 provisioning endpoints (PR2 skeleton) — mounted at /scim/v2.
 *
 * Auth: a dedicated bearer token (LUMEY_SCIM_TOKEN env, ≥32 chars), compared
 * constant-time. When the env is UNSET the whole surface answers 404 —
 * provisioning is off unless deliberately enabled. Today the token is
 * deployment-wide and rows land in the default org (per-org tokens arrive
 * with multi-org onboarding — see docs/modules/SSO.md).
 */
import { Router, type Request, type Response, type NextFunction } from 'express';
import { timingSafeEqual } from 'crypto';
import { env } from '../config/env';
import { securityLogger } from '../lib/logger';
import * as scim from '../services/scim.service';

function scimAuth(req: Request, res: Response, next: NextFunction) {
  const configured = env.LUMEY_SCIM_TOKEN;
  if (!configured) {
    // Feature off — indistinguishable from an unmounted route.
    res.status(404).json({ detail: 'Not found' });
    return;
  }
  const header = req.headers.authorization ?? '';
  const presented = header.startsWith('Bearer ') ? header.slice(7) : '';
  const a = Buffer.from(presented);
  const b = Buffer.from(configured);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    securityLogger.warn({ event: 'scim_auth_failed', ip: req.ip }, 'scim auth failed');
    res.status(401).json({ detail: 'Unauthorized' });
    return;
  }
  next();
}

const router = Router();
router.use(scimAuth);

router.post('/Users', async (req, res, next) => {
  try {
    res.status(201).json(await scim.scimCreateUser(req.body));
  } catch (err) {
    next(err);
  }
});

router.get('/Users', async (req, res, next) => {
  try {
    const result = await scim.scimListUsers(req.query.filter ? String(req.query.filter) : undefined);
    res.json({
      schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'],
      totalResults: result.totalResults,
      startIndex: 1,
      itemsPerPage: result.Resources.length,
      Resources: result.Resources,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/Users/:id', async (req, res, next) => {
  try {
    res.json(await scim.scimGetUser(req.params.id));
  } catch (err) {
    next(err);
  }
});

router.put('/Users/:id', async (req, res, next) => {
  try {
    res.json(await scim.scimReplaceUser(req.params.id, req.body));
  } catch (err) {
    next(err);
  }
});

router.patch('/Users/:id', async (req, res, next) => {
  try {
    res.json(await scim.scimPatchUser(req.params.id, req.body?.Operations ?? []));
  } catch (err) {
    next(err);
  }
});

export default router;

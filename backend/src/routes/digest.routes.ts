import { Router } from 'express';
import type { Request, Response, NextFunction } from 'express';
import { authenticate } from '../middleware/authenticate';
import { buildDigest } from '../services/digest.service';

const router = Router();

// The chief-of-staff digest — the caller's OWN org (tenant from the session,
// never the URL). Same posture as observability: no route-level role gate;
// the payload is org-level aggregates with no per-run identities.
router.get('/', authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const hours = Number(req.query.hours) || 24;
    res.json({ success: true, data: await buildDigest(req.user!.organizationId, hours) });
  } catch (err) {
    next(err);
  }
});

export default router;

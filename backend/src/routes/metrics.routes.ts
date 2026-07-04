/**
 * GET /metrics — the Prometheus scrape endpoint (PR3). Mounted at the app
 * root (not /api/v1) per convention.
 *
 * Auth: open by default (the Prometheus norm on private networks); set
 * LUMEY_METRICS_TOKEN to require `Authorization: Bearer <token>` when the
 * backend is internet-facing. Compared constant-time like the SCIM gate.
 */
import { Router, type Request, type Response, type NextFunction } from 'express';
import { timingSafeEqual } from 'crypto';
import { env } from '../config/env';
import { renderMetrics, metricsContentType } from '../observability/metrics';

function metricsAuth(req: Request, res: Response, next: NextFunction) {
  const configured = env.LUMEY_METRICS_TOKEN;
  if (!configured) return next(); // open — standard scrape posture
  const header = req.headers.authorization ?? '';
  const presented = header.startsWith('Bearer ') ? header.slice(7) : '';
  const a = Buffer.from(presented);
  const b = Buffer.from(configured);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    res.status(401).end();
    return;
  }
  next();
}

const router = Router();

router.get('/', metricsAuth, async (_req, res, next) => {
  try {
    res.setHeader('Content-Type', metricsContentType);
    res.end(await renderMetrics());
  } catch (err) {
    next(err);
  }
});

export default router;

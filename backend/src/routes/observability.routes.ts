import { Router } from 'express';
import { authenticate } from '../middleware/authenticate';
import * as handler from '../handlers/observability.handler';

const router = Router();

// Same posture as the fleet console: no route-level role gate — the service
// scopes results to what the viewer may see (agent visibility + org +
// membership), so an unauthorised caller just gets an empty summary.
router.get('/summary', authenticate, handler.observabilitySummaryHandler);

export default router;

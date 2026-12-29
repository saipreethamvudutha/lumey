import { Router } from 'express';
import { authenticate } from '../middleware/authenticate';
import { reply } from '../lib/route';
import { getAgentInsights, getAgentRuns } from '../services/agentInsights.service';
import * as handler from '../handlers/observability.handler';

const router = Router();

// Same posture as the fleet console: no route-level role gate — the service
// scopes results to what the viewer may see (agent visibility + org +
// membership), so an unauthorised caller just gets an empty summary.
router.get('/summary', authenticate, handler.observabilitySummaryHandler);
// Live concurrency + provider-pressure snapshot (per-project active/queued,
// caps, provider saturation/breaker). Scoped to what the viewer may see.
router.get('/concurrency', authenticate, handler.concurrencySnapshotHandler);

// Per agent: how its runs end, which tools fail it, which model suits it, and what to change.
router.get('/agents', authenticate, reply((req) => getAgentInsights(req.user!, Number(req.query.days) || 7)));
router.get('/agents/:id/runs', authenticate, reply((req) => getAgentRuns(req.user!, req.params.id, Number(req.query.limit) || 25)));

export default router;

import type { Request, Response, NextFunction } from 'express';
import { getObservabilitySummary } from '../services/observability.service';
import { getConcurrencySnapshot } from '../services/concurrency.service';

function viewerFrom(req: Request) {
  return {
    id: req.user!.id,
    role: req.user!.role,
    canViewAgents: req.user!.canViewAgents,
    organizationId: req.user!.organizationId,
  };
}

// GET /api/v1/observability/summary?days= — the KPI rollup for the UI
// (success rate, median/p95 duration, queue wait, tokens, HITL backlog,
// per-model health). Empty for viewers who can't see the fleet.
export async function observabilitySummaryHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const days = Number(req.query.days) || 7;
    res.json({ success: true, data: await getObservabilitySummary(viewerFrom(req), days) });
  } catch (err) {
    next(err);
  }
}

// GET /api/v1/observability/concurrency — the live contention picture:
// active/queued runs per project (+ whether a project or the org is at its cap)
// and provider capacity/breaker pressure. Empty for viewers who can't see the fleet.
export async function concurrencySnapshotHandler(req: Request, res: Response, next: NextFunction) {
  try {
    res.json({ success: true, data: await getConcurrencySnapshot(viewerFrom(req)) });
  } catch (err) {
    next(err);
  }
}

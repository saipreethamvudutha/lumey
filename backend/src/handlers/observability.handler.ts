import type { Request, Response, NextFunction } from 'express';
import { getObservabilitySummary } from '../services/observability.service';

// GET /api/v1/observability/summary?days= — the KPI rollup for the UI
// (success rate, median/p95 duration, queue wait, tokens, HITL backlog,
// per-model health). Empty for viewers who can't see the fleet.
export async function observabilitySummaryHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const days = Number(req.query.days) || 7;
    const viewer = {
      id: req.user!.id,
      role: req.user!.role,
      canViewAgents: req.user!.canViewAgents,
      organizationId: req.user!.organizationId,
    };
    res.json({ success: true, data: await getObservabilitySummary(viewer, days) });
  } catch (err) {
    next(err);
  }
}

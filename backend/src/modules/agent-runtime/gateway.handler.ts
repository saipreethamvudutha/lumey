/**
 * Gateway 2.0 admin surface (PR6): route policies, the request flight
 * recorder, the dashboard rollup, and the live budget status. All org-scoped
 * from the session — never from the URL.
 */
import type { Request, Response, NextFunction } from 'express';
import { listRoutePolicies, createRoutePolicy, updateRoutePolicy, deleteRoutePolicy } from '../../services/gatewayPolicy.service';
import { listModelRequests, getGatewaySummary } from '../../services/gatewayAudit.service';
import { checkFrontierBudget } from '../../services/gatewayBudget.service';
import { logActivity } from '../../services/activity.service';

// GET /api/v1/gateway/route-policies
export async function listRoutePoliciesHandler(req: Request, res: Response, next: NextFunction) {
  try {
    res.json({ success: true, data: await listRoutePolicies(req.user!.organizationId) });
  } catch (err) {
    next(err);
  }
}

// POST /api/v1/gateway/route-policies — audited: routing is a cost/sovereignty control.
export async function createRoutePolicyHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const policy = await createRoutePolicy(req.user!.organizationId, req.body);
    await logActivity({
      userId: req.user!.id,
      action: 'created_route_policy',
      targetType: 'organization',
      targetId: req.user!.organizationId,
      details: { policyId: policy.id, name: policy.name },
    });
    res.status(201).json({ success: true, data: policy });
  } catch (err) {
    next(err);
  }
}

// PATCH /api/v1/gateway/route-policies/:id
export async function updateRoutePolicyHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const policy = await updateRoutePolicy(req.user!.organizationId, req.params.id, req.body);
    await logActivity({
      userId: req.user!.id,
      action: 'updated_route_policy',
      targetType: 'organization',
      targetId: req.user!.organizationId,
      details: { policyId: policy.id, name: policy.name, changes: Object.keys(req.body ?? {}) },
    });
    res.json({ success: true, data: policy });
  } catch (err) {
    next(err);
  }
}

// DELETE /api/v1/gateway/route-policies/:id
export async function deleteRoutePolicyHandler(req: Request, res: Response, next: NextFunction) {
  try {
    await deleteRoutePolicy(req.user!.organizationId, req.params.id);
    await logActivity({
      userId: req.user!.id,
      action: 'deleted_route_policy',
      targetType: 'organization',
      targetId: req.user!.organizationId,
      details: { policyId: req.params.id },
    });
    res.json({ success: true, data: null });
  } catch (err) {
    next(err);
  }
}

// GET /api/v1/gateway/requests?days=&limit= — the flight recorder, newest first.
export async function listGatewayRequestsHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const { days, limit } = req.query as { days?: number; limit?: number };
    res.json({ success: true, data: await listModelRequests(req.user!.organizationId, { days, limit }) });
  } catch (err) {
    next(err);
  }
}

// GET /api/v1/gateway/summary?days= — the dashboard rollup + budget status.
export async function gatewaySummaryHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const { days } = req.query as { days?: number };
    const [summary, budget] = await Promise.all([
      getGatewaySummary(req.user!.organizationId, days ?? 30),
      checkFrontierBudget(req.user!.organizationId),
    ]);
    res.json({ success: true, data: { ...summary, budget } });
  } catch (err) {
    next(err);
  }
}

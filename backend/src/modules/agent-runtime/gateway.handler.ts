/**
 * Gateway 2.0 admin surface (PR6): route policies, the request flight
 * recorder, the dashboard rollup, and the live budget status. All org-scoped
 * from the session — never from the URL.
 */
import type { Request, Response, NextFunction } from 'express';
import { listRoutePolicies, createRoutePolicy, updateRoutePolicy, deleteRoutePolicy } from '../../services/gatewayPolicy.service';
import { listModelRequests, getGatewaySummary } from '../../services/gatewayAudit.service';
import { checkFrontierBudget } from '../../services/gatewayBudget.service';
import { getApiFallbackMode, setApiFallbackMode } from '../../services/apiFallback.service';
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

// GET /api/v1/gateway/api-fallback
export async function getApiFallbackHandler(req: Request, res: Response, next: NextFunction) {
  try {
    res.json({ success: true, data: { mode: await getApiFallbackMode(req.user!.organizationId) } });
  } catch (err) {
    next(err);
  }
}

// PUT /api/v1/gateway/api-fallback — audited: it decides whether code may leave the network.
export async function setApiFallbackHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const { mode } = req.body as { mode: 'off' | 'ask' | 'auto' };
    await setApiFallbackMode(req.user!.organizationId, mode);
    await logActivity({
      userId: req.user!.id,
      action: 'updated_api_fallback',
      targetType: 'organization',
      targetId: req.user!.organizationId,
      details: { mode },
    });
    res.json({ success: true, data: { mode } });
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

// ─── Per-org provider connections (DB-backed, encrypted keys) ───

// GET /api/v1/gateway/providers — the org's saved tier connections (key
// redacted to hasApiKey). Tiers with no row fall back to the deployment env.
export async function listProviderConfigsHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const { listProviderConfigs } = await import('../../services/modelProviderConfig.service');
    res.json({ success: true, data: await listProviderConfigs(req.user!.organizationId) });
  } catch (err) {
    next(err);
  }
}

// PUT /api/v1/gateway/providers/:kind — save one tier's connection. The API
// key is sealed at rest and never returned; omit it to keep the stored one.
export async function upsertProviderConfigHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const { upsertProviderConfig } = await import('../../services/modelProviderConfig.service');
    const body = req.body ?? {};
    const config = await upsertProviderConfig(req.user!.organizationId, String(req.params.kind), {
      baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : body.baseUrl === null ? null : undefined,
      model: typeof body.model === 'string' ? body.model : '',
      apiKey: typeof body.apiKey === 'string' ? body.apiKey : body.apiKey === null ? null : undefined,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      // Provider concurrency cap (governor). number = set, null = clear, omitted = keep.
      maxConcurrentRequests:
        typeof body.maxConcurrentRequests === 'number' ? body.maxConcurrentRequests
          : body.maxConcurrentRequests === null ? null
          : undefined,
    });
    res.json({ success: true, data: config });
  } catch (err) {
    next(err);
  }
}

// DELETE /api/v1/gateway/providers/:kind — drop the connection (env fallback).
export async function deleteProviderConfigHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const { deleteProviderConfig } = await import('../../services/modelProviderConfig.service');
    await deleteProviderConfig(req.user!.organizationId, String(req.params.kind));
    res.json({ success: true, data: { kind: req.params.kind } });
  } catch (err) {
    next(err);
  }
}

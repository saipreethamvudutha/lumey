/**
 * Organization admin surface (PR1) — the caller's OWN org, always. There is
 * deliberately no `/organizations/:id`: the tenant boundary comes from the
 * authenticated user (`req.user.organizationId`), never from a client-supplied
 * id, so cross-org probing is impossible by construction.
 */
import type { Request, Response, NextFunction } from 'express';
import {
  getOrganization,
  updateOrganization,
  listEntitlements,
  setEntitlement,
} from '../services/organization.service';
import { ConfigEntitlements } from '../kernel';
import { logActivity } from '../services/activity.service';

/**
 * The registered module keys (each module manifest's `entitlement ?? id`).
 * Kept as a literal instead of importing module manifests so this admin
 * surface stays light; a new module adds its key here alongside its
 * `registry.register(...)` in index.ts.
 */
const KNOWN_MODULE_KEYS = ['comments', 'notifications', 'agent-runtime'];

// Env-fallback resolution for keys without a DB row — same config source the
// kernel uses (LUMEY_DISABLED_MODULES), parsed once per process.
const envEntitlements = new ConfigEntitlements();

// GET /api/v1/organization — the caller's org, with usage counts.
export async function getMyOrganizationHandler(req: Request, res: Response, next: NextFunction) {
  try {
    res.json({ success: true, data: await getOrganization(req.user!.organizationId) });
  } catch (err) {
    next(err);
  }
}

// PATCH /api/v1/organization — rename / settings (SUPER_ADMIN, gated at route).
export async function updateOrganizationHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const org = await updateOrganization(req.user!.organizationId, req.body);
    await logActivity({
      userId: req.user!.id,
      action: 'updated_organization',
      targetType: 'organization',
      targetId: org.id,
      details: { fields: Object.keys(req.body) },
    });
    res.json({ success: true, data: org });
  } catch (err) {
    next(err);
  }
}

// GET /api/v1/organization/entitlements — effective module entitlements
// (DB-row-first, env fallback), one row per known module key.
export async function listEntitlementsHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const rows = await listEntitlements(
      req.user!.organizationId,
      KNOWN_MODULE_KEYS,
      (key) => envEntitlements.isEnabled(key),
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    next(err);
  }
}

// PUT /api/v1/organization/entitlements/:moduleKey — upsert one DB row
// (SUPER_ADMIN). Module *boot* honors this at next restart; see
// kernel/dbEntitlements.ts for the mounting-vs-boot semantics.
export async function setEntitlementHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const row = await setEntitlement(req.user!.organizationId, req.params.moduleKey, req.body.enabled);
    await logActivity({
      userId: req.user!.id,
      action: 'set_entitlement',
      targetType: 'organization',
      targetId: req.user!.organizationId,
      details: { moduleKey: row.moduleKey, enabled: row.enabled },
    });
    res.json({ success: true, data: row });
  } catch (err) {
    next(err);
  }
}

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
import {
  listIdentityProviders,
  createIdentityProvider,
  updateIdentityProvider,
  deleteIdentityProvider,
} from '../services/identityProvider.service';
import { logActivity } from '../services/activity.service';
import { listSigningKeys, rotateSigningKey } from '../services/receiptKeyring.service';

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

// GET /api/v1/organization/receipt-keys — the receipt signing keyring
// (metadata only: kid, status, timestamps — never key material).
export async function listReceiptKeysHandler(req: Request, res: Response, next: NextFunction) {
  try {
    res.json({ success: true, data: await listSigningKeys(req.user!.organizationId) });
  } catch (err) {
    next(err);
  }
}

// POST /api/v1/organization/receipt-keys/rotate — retire the active signing
// key and mint a fresh kid. Historical receipts keep verifying via their own
// kid; only receipts issued from now on use the new key. Audited.
export async function rotateReceiptKeyHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await rotateSigningKey(req.user!.organizationId);
    await logActivity({
      userId: req.user!.id,
      action: 'rotated_receipt_key',
      targetType: 'organization',
      targetId: req.user!.organizationId,
      details: {
        newKid: result.active.kid,
        retiredKids: result.retired.map((k) => k.kid),
      },
    });
    res.status(201).json({ success: true, data: result });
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

// ─── Identity providers (PR2) — org-scoped, SUPER_ADMIN (gated at route) ────

export async function listIdpsHandler(req: Request, res: Response, next: NextFunction) {
  try {
    res.json({ success: true, data: await listIdentityProviders(req.user!.organizationId) });
  } catch (err) {
    next(err);
  }
}

export async function createIdpHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const idp = await createIdentityProvider(req.user!.organizationId, req.body);
    await logActivity({
      userId: req.user!.id,
      action: 'created_identity_provider',
      targetType: 'identity_provider',
      targetId: idp.id,
      details: { name: idp.name, type: idp.type },
    });
    res.status(201).json({ success: true, data: idp });
  } catch (err) {
    next(err);
  }
}

export async function updateIdpHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const idp = await updateIdentityProvider(req.user!.organizationId, req.params.id, req.body);
    await logActivity({
      userId: req.user!.id,
      action: 'updated_identity_provider',
      targetType: 'identity_provider',
      targetId: idp.id,
      details: { fields: Object.keys(req.body) },
    });
    res.json({ success: true, data: idp });
  } catch (err) {
    next(err);
  }
}

export async function deleteIdpHandler(req: Request, res: Response, next: NextFunction) {
  try {
    await deleteIdentityProvider(req.user!.organizationId, req.params.id);
    await logActivity({
      userId: req.user!.id,
      action: 'deleted_identity_provider',
      targetType: 'identity_provider',
      targetId: req.params.id,
    });
    res.json({ success: true, data: { deleted: true } });
  } catch (err) {
    next(err);
  }
}

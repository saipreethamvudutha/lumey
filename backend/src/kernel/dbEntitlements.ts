/**
 * DB-backed entitlements (PR1) — the long-term replacement for the env-only
 * `ConfigEntitlements`, resolved per organization.
 *
 * Resolution order for a module key:
 *   1. An `OrganizationEntitlement` row for the org  → its `enabled` value.
 *   2. No row                                        → the env default
 *      (`LUMEY_DISABLED_MODULES`, via ConfigEntitlements).
 *
 * The registry needs a SYNCHRONOUS `isEnabled` at construction time (route
 * mounting happens at module scope), but the DB can only be read async — so
 * this class starts life answering from the env fallback and is `hydrate()`d
 * from the DB during bootstrap, BEFORE `registry.boot()` runs. Consequences,
 * stated explicitly rather than hidden:
 *
 *   - Module *boot* (init hooks, event subscriptions, workers) honors the DB.
 *   - Route *mounting* honors the env snapshot at process start; a DB change
 *     to an entitlement therefore takes full effect on the next restart.
 *     (Single-org, restart-tolerant today; when multi-tenant mounting lands,
 *     mounting moves behind a per-request org resolve and this defer ends.)
 *
 * Today there is exactly one org (the default), so hydrate() loads that org's
 * rows. The `forOrg` map is keyed by org id, ready for multi-org hydration
 * without an interface change.
 */

import { ConfigEntitlements } from './entitlements';
import type { Entitlements } from './entitlements';

/** The subset of PrismaClient this kernel piece needs (kept narrow for tests). */
interface EntitlementStore {
  organizationEntitlement: {
    findMany(args: { where: { organizationId: string } }): Promise<{ moduleKey: string; enabled: boolean }[]>;
  };
}

export class DbEntitlements implements Entitlements {
  private readonly envFallback: Entitlements;
  /** moduleKey → enabled, from OrganizationEntitlement rows. Empty until hydrated. */
  private dbRows = new Map<string, boolean>();
  private hydratedOrgId: string | null = null;

  constructor(envFallback: Entitlements = new ConfigEntitlements()) {
    this.envFallback = envFallback;
  }

  /** DB row wins; keys without a row fall back to the env default. */
  isEnabled(entitlementKey: string): boolean {
    const row = this.dbRows.get(entitlementKey);
    if (row !== undefined) return row;
    return this.envFallback.isEnabled(entitlementKey);
  }

  /**
   * Load the org's entitlement rows. Failure-tolerant by design: if the DB
   * isn't reachable during boot, the env fallback keeps answering and the
   * error propagates to the caller to log — entitlements must never be the
   * reason the platform can't start.
   */
  async hydrate(store: EntitlementStore, organizationId: string): Promise<void> {
    const rows = await store.organizationEntitlement.findMany({ where: { organizationId } });
    this.dbRows = new Map(rows.map((r) => [r.moduleKey, r.enabled]));
    this.hydratedOrgId = organizationId;
  }

  /** Which org the current rows belong to (null before first hydrate). */
  get organizationId(): string | null {
    return this.hydratedOrgId;
  }
}

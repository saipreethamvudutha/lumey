/**
 * Organization service — the tenant boundary's home (PR1).
 *
 * Lumey is "single-org now, multi-org clean later": every deployment has at
 * least the default org (slug "default", created by the tenancy migration's
 * backfill), every user/project/run belongs to exactly one org, and all the
 * helpers here are written against the boundary — not against the assumption
 * that there is only one tenant.
 *
 * Project membership stays the inner authorization layer; the org answers the
 * outer question ("may this principal be here at all?").
 */
import prisma from '../config/database';
import { NotFoundError, ValidationError } from '../utils/errors';

/** The org the tenancy migration backfills every pre-tenancy row into. */
export const DEFAULT_ORG_SLUG = 'default';

// Process-lifetime cache: the default org's id never changes once created,
// and seeds/boot paths ask for it repeatedly.
let defaultOrgIdCache: string | null = null;

/**
 * Id of the default organization. Creates it if missing (idempotent by slug),
 * so seeds and tests work against an empty database without ordering games.
 */
export async function getDefaultOrganizationId(): Promise<string> {
  if (defaultOrgIdCache) return defaultOrgIdCache;
  const org = await prisma.organization.upsert({
    where: { slug: DEFAULT_ORG_SLUG },
    update: {},
    create: { name: 'My organization', slug: DEFAULT_ORG_SLUG },
    select: { id: true },
  });
  defaultOrgIdCache = org.id;
  return org.id;
}

/** Test hook — clears the process cache so unit tests can re-stub prisma. */
export function clearDefaultOrgCache(): void {
  defaultOrgIdCache = null;
}

/**
 * The organization a user belongs to. One indexed PK select; used by write
 * paths that must stamp `organizationId` but only have a userId in hand
 * (activity log, idempotency store).
 */
export async function resolveUserOrganizationId(userId: string): Promise<string> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { organizationId: true },
  });
  if (!user) throw new NotFoundError('User not found');
  return user.organizationId;
}

// ─── Org admin surface (GET/PATCH /organization, entitlements) ─────────────

export interface OrganizationSummary {
  id: string;
  name: string;
  slug: string;
  status: 'ACTIVE' | 'SUSPENDED';
  settings: unknown;
  /** Fairness cap: max live agent runs at once; null = unlimited. */
  maxConcurrentRuns: number | null;
  createdAt: Date;
  counts: { users: number; projects: number; agents: number };
}

/** The caller's organization, with light usage counts for the admin page. */
export async function getOrganization(organizationId: string): Promise<OrganizationSummary> {
  const org = await prisma.organization.findUnique({ where: { id: organizationId } });
  if (!org) throw new NotFoundError('Organization not found');
  const [users, projects, agents] = await Promise.all([
    prisma.user.count({ where: { organizationId, isActive: true } }),
    prisma.project.count({ where: { organizationId } }),
    prisma.user.count({ where: { organizationId, isActive: true, userType: 'AGENT' } }),
  ]);
  return {
    id: org.id,
    name: org.name,
    slug: org.slug,
    status: org.status,
    settings: org.settings,
    maxConcurrentRuns: org.maxConcurrentRuns,
    createdAt: org.createdAt,
    counts: { users, projects, agents },
  };
}

/** Rename the org / adjust settings. Slug is identity — not editable here. */
export async function updateOrganization(
  organizationId: string,
  data: { name?: string; settings?: Record<string, unknown>; maxConcurrentRuns?: number | null },
) {
  const name = data.name?.trim();
  if (name !== undefined && name.length === 0) {
    throw new ValidationError('Organization name cannot be empty');
  }
  if (data.maxConcurrentRuns != null && (!Number.isInteger(data.maxConcurrentRuns) || data.maxConcurrentRuns <= 0)) {
    throw new ValidationError('maxConcurrentRuns must be a positive integer (or null for unlimited).');
  }
  return prisma.organization.update({
    where: { id: organizationId },
    data: {
      ...(name !== undefined ? { name } : {}),
      ...(data.settings !== undefined ? { settings: data.settings as never } : {}),
      ...(data.maxConcurrentRuns !== undefined ? { maxConcurrentRuns: data.maxConcurrentRuns } : {}),
    },
    select: { id: true, name: true, slug: true, status: true, settings: true, maxConcurrentRuns: true },
  });
}

export interface EntitlementRow {
  moduleKey: string;
  enabled: boolean;
  /** 'db' = an explicit org row; 'env' = falling back to config default. */
  source: 'db' | 'env';
}

/**
 * Effective entitlements for an org: every registered module key, resolved
 * DB-row-first with the env config as the fallback for keys without a row.
 * `knownKeys` comes from the module registry so the admin UI lists real
 * modules, not just whatever happens to have rows.
 */
export async function listEntitlements(
  organizationId: string,
  knownKeys: string[],
  envIsEnabled: (key: string) => boolean,
): Promise<EntitlementRow[]> {
  const rows = await prisma.organizationEntitlement.findMany({ where: { organizationId } });
  const byKey = new Map(rows.map((r) => [r.moduleKey, r.enabled]));
  const keys = [...new Set([...knownKeys, ...byKey.keys()])].sort();
  return keys.map((moduleKey) => ({
    moduleKey,
    enabled: byKey.has(moduleKey) ? byKey.get(moduleKey)! : envIsEnabled(moduleKey),
    source: byKey.has(moduleKey) ? 'db' : 'env',
  }));
}

/** Upsert one org entitlement row (SUPER_ADMIN only — enforced at the route). */
export async function setEntitlement(organizationId: string, moduleKey: string, enabled: boolean) {
  const key = moduleKey.trim();
  if (!key) throw new ValidationError('moduleKey is required');
  return prisma.organizationEntitlement.upsert({
    where: { organizationId_moduleKey: { organizationId, moduleKey: key } },
    update: { enabled },
    create: { organizationId, moduleKey: key, enabled },
    select: { moduleKey: true, enabled: true },
  });
}

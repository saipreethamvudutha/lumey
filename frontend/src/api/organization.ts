import api from './client';

/** The caller's organization — Lumey's outer tenant boundary (PR1). */
export interface Organization {
  id: string;
  name: string;
  slug: string;
  status: 'ACTIVE' | 'SUSPENDED';
  settings: Record<string, unknown>;
  /** Fairness cap: max live agent runs at once; null = unlimited. */
  maxConcurrentRuns: number | null;
  createdAt: string;
  counts: { users: number; projects: number; agents: number };
}

export interface OrgEntitlement {
  moduleKey: string;
  enabled: boolean;
  /** 'db' = explicit org row; 'env' = LUMEY_DISABLED_MODULES default. */
  source: 'db' | 'env';
}

export async function getMyOrganization(): Promise<Organization> {
  const { data } = await api.get('/organization');
  return data.data;
}

export async function updateOrganization(input: { name?: string; settings?: Record<string, unknown>; maxConcurrentRuns?: number | null }) {
  const { data } = await api.patch('/organization', input);
  return data.data as Pick<Organization, 'id' | 'name' | 'slug' | 'status' | 'settings'>;
}

export async function listEntitlements(): Promise<OrgEntitlement[]> {
  const { data } = await api.get('/organization/entitlements');
  return data.data;
}

export async function setEntitlement(moduleKey: string, enabled: boolean) {
  const { data } = await api.put(`/organization/entitlements/${encodeURIComponent(moduleKey)}`, { enabled });
  return data.data as { moduleKey: string; enabled: boolean };
}

// ─── Identity providers (PR2) — org SSO configuration ──────────────────────

export interface IdentityProvider {
  id: string;
  type: 'OIDC' | 'SAML';
  name: string;
  issuer: string | null;
  discoveryUrl: string | null;
  clientId: string | null;
  /** Env-var NAME on the backend host — never the secret value. */
  clientSecretRef: string | null;
  domains: string[];
  jitProvisioning: boolean;
  roleMapping: Record<string, unknown>;
  isEnabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export type IdpInput = Partial<
  Pick<IdentityProvider, 'type' | 'name' | 'issuer' | 'discoveryUrl' | 'clientId' | 'clientSecretRef' | 'domains' | 'jitProvisioning' | 'roleMapping' | 'isEnabled'>
>;

export async function listIdentityProviders(): Promise<IdentityProvider[]> {
  const { data } = await api.get('/organization/identity-providers');
  return data.data;
}

export async function createIdentityProvider(input: IdpInput & { name: string }): Promise<IdentityProvider> {
  const { data } = await api.post('/organization/identity-providers', input);
  return data.data;
}

export async function updateIdentityProvider(id: string, input: IdpInput): Promise<IdentityProvider> {
  const { data } = await api.patch(`/organization/identity-providers/${id}`, input);
  return data.data;
}

export async function deleteIdentityProvider(id: string): Promise<void> {
  await api.delete(`/organization/identity-providers/${id}`);
}

/** Receipt signing key METADATA (PR4) — kid/status/timestamps, never key material. */
export interface ReceiptSigningKey {
  id: string;
  kid: string;
  status: 'ACTIVE' | 'RETIRED';
  algorithm: string;
  createdAt: string;
  activatedAt: string | null;
  retiredAt: string | null;
}

export async function listReceiptKeys(): Promise<ReceiptSigningKey[]> {
  const { data } = await api.get('/organization/receipt-keys');
  return data.data;
}

/** Retire the active key + mint a fresh kid. Historical receipts stay valid. */
export async function rotateReceiptKey(): Promise<{ retired: ReceiptSigningKey[]; active: ReceiptSigningKey }> {
  const { data } = await api.post('/organization/receipt-keys/rotate');
  return data.data;
}

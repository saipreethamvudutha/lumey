import api from './client';

/** The caller's organization — Lumey's outer tenant boundary (PR1). */
export interface Organization {
  id: string;
  name: string;
  slug: string;
  status: 'ACTIVE' | 'SUSPENDED';
  settings: Record<string, unknown>;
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

export async function updateOrganization(input: { name?: string; settings?: Record<string, unknown> }) {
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

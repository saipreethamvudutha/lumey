import api from './client';

/** SSO discovery + flow-start helpers (PR2). */

export interface SsoProviderHint {
  id: string;
  name: string;
}

/** Which IdP (if any) claims this email's domain? Public endpoint. */
export async function discoverSsoProvider(email: string): Promise<SsoProviderHint | null> {
  const { data } = await api.get('/auth/sso/discover', { params: { email } });
  return data.data.provider;
}

/**
 * The URL that BEGINS the OIDC flow. This is a top-level browser navigation
 * (the backend 302s to the IdP), not an XHR — same base URL as the api client
 * so dev rides the Vite proxy and prod hits the backend host directly.
 */
export function ssoStartUrl(providerId: string): string {
  const base = (import.meta.env.VITE_API_URL || '') + '/api/v1';
  return `${base}/auth/sso/${encodeURIComponent(providerId)}/start`;
}

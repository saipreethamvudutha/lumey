import './../test/prismaMock';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { prismaMock } from '../test/prismaMock';
import { env } from '../config/env';
import { UserRole } from '@prisma/client';

// ─── Module mocks ───────────────────────────────────────────────────────────
const { oidcMocks, issueSessionSpy, logActivitySpy } = vi.hoisted(() => ({
  oidcMocks: {
    fetchDiscovery: vi.fn(),
    exchangeCode: vi.fn(),
    validateIdToken: vi.fn(),
  },
  issueSessionSpy: vi.fn(),
  logActivitySpy: vi.fn(),
}));

vi.mock('../integrations/oidc', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  fetchDiscovery: oidcMocks.fetchDiscovery,
  exchangeCode: oidcMocks.exchangeCode,
  validateIdToken: oidcMocks.validateIdToken,
}));
vi.mock('./auth.service', () => ({ __esModule: true, issueSession: issueSessionSpy }));
vi.mock('./activity.service', () => ({ __esModule: true, logActivity: logActivitySpy }));
// bcrypt is slow — SSO only ever writes an unusable random hash.
vi.mock('../utils/password', () => ({ __esModule: true, hashPassword: vi.fn(async () => '$2b$12$unusable') }));

import {
  discoverSsoProvider,
  startSso,
  handleSsoCallback,
  resolveMappedRole,
  ssoCallbackUrl,
} from './sso.service';

const DISCOVERY = {
  issuer: 'https://idp.example',
  authorization_endpoint: 'https://idp.example/authorize',
  token_endpoint: 'https://idp.example/token',
  jwks_uri: 'https://idp.example/jwks',
};

const PROVIDER = {
  id: 'idp-1',
  organizationId: 'org-1',
  type: 'OIDC',
  name: 'Exargen Keycloak',
  issuer: 'https://idp.example',
  discoveryUrl: null,
  clientId: 'lumey',
  clientSecretRef: 'TEST_SSO_SECRET',
  ssoEntryPoint: null,
  certificatePem: null,
  domains: ['exargen.in'],
  jitProvisioning: true,
  roleMapping: {},
  isEnabled: true,
};

function stateFor(pid = 'idp-1', nonce = 'n-1') {
  return jwt.sign({ pid, nonce, aud: 'lumey-sso-state' }, env.JWT_ACCESS_SECRET, { algorithm: 'HS256', expiresIn: '10m' });
}

function claims(over: Record<string, unknown> = {}) {
  return { sub: 'ext-sub-1', email: 'dev@exargen.in', email_verified: true, name: 'Dev User', ...over };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.TEST_SSO_SECRET = 's3cret';
  oidcMocks.fetchDiscovery.mockResolvedValue(DISCOVERY);
  oidcMocks.exchangeCode.mockResolvedValue({ idToken: 'idt' });
  oidcMocks.validateIdToken.mockResolvedValue(claims());
  issueSessionSpy.mockResolvedValue({ accessToken: 'at', refreshToken: 'rt', user: { id: 'u1' } });
  prismaMock.identityProvider.findUnique.mockResolvedValue(PROVIDER as never);
});

describe('discoverSsoProvider', () => {
  it('routes an email domain to the enabled OIDC provider (id+name only)', async () => {
    prismaMock.identityProvider.findFirst.mockResolvedValue({ id: 'idp-1', name: 'Exargen Keycloak' } as never);
    expect(await discoverSsoProvider('Dev@Exargen.IN')).toEqual({ id: 'idp-1', name: 'Exargen Keycloak' });
    expect(prismaMock.identityProvider.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ isEnabled: true, type: 'OIDC', domains: { has: 'exargen.in' } }) }),
    );
  });

  it('returns null when no provider claims the domain', async () => {
    prismaMock.identityProvider.findFirst.mockResolvedValue(null as never);
    expect(await discoverSsoProvider('a@nowhere.dev')).toBeNull();
  });
});

describe('startSso', () => {
  it('builds the IdP authorization URL with our callback, a state JWT and nonce', async () => {
    const url = new URL(await startSso('idp-1'));
    expect(url.origin + url.pathname).toBe('https://idp.example/authorize');
    expect(url.searchParams.get('client_id')).toBe('lumey');
    expect(url.searchParams.get('redirect_uri')).toBe(ssoCallbackUrl());
    const state = url.searchParams.get('state')!;
    const decoded = jwt.verify(state, env.JWT_ACCESS_SECRET, { audience: 'lumey-sso-state' }) as jwt.JwtPayload;
    expect(decoded.pid).toBe('idp-1');
    expect(decoded.nonce).toBe(url.searchParams.get('nonce'));
  });

  it('404s a disabled provider', async () => {
    prismaMock.identityProvider.findUnique.mockResolvedValue({ ...PROVIDER, isEnabled: false } as never);
    await expect(startSso('idp-1')).rejects.toThrow(/not found/);
  });
});

describe('resolveMappedRole — privilege ceiling', () => {
  it('maps the first matching group, falls back to default, then ENGINEER', () => {
    const mapping = { default: 'CLIENT', groups: { admins: 'ADMIN', pms: 'PRODUCT_MANAGER' } };
    expect(resolveMappedRole(mapping, ['pms', 'admins'])).toBe(UserRole.PRODUCT_MANAGER);
    expect(resolveMappedRole(mapping, ['nobody'])).toBe(UserRole.CLIENT);
    expect(resolveMappedRole({}, undefined)).toBe(UserRole.ENGINEER);
  });

  it('can NEVER mint SUPER_ADMIN — ceiling holds even when the mapping tries', () => {
    const mapping = { default: 'SUPER_ADMIN', groups: { root: 'SUPER_ADMIN' } };
    expect(resolveMappedRole(mapping, ['root'])).toBe(UserRole.ENGINEER);
  });
});

describe('handleSsoCallback', () => {
  it('rejects an invalid/expired state before touching the network', async () => {
    await expect(handleSsoCallback({ code: 'c', state: 'garbage' })).rejects.toThrow(/state invalid/);
    expect(oidcMocks.exchangeCode).not.toHaveBeenCalled();
  });

  it('logs a linked identity straight in (updates lastLoginAt, issues session)', async () => {
    prismaMock.authIdentity.findUnique.mockResolvedValue({
      id: 'ai-1',
      user: { id: 'u1', isActive: true, organizationId: 'org-1' },
    } as never);

    const session = await handleSsoCallback({ code: 'c', state: stateFor() });

    expect(prismaMock.authIdentity.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'ai-1' } }),
    );
    expect(issueSessionSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'u1' }), expect.anything(), { event: 'sso_login_success' },
    );
    expect(session.accessToken).toBe('at');
  });

  it('refuses a linked user who now belongs to ANOTHER org', async () => {
    prismaMock.authIdentity.findUnique.mockResolvedValue({
      id: 'ai-1', user: { id: 'u1', isActive: true, organizationId: 'org-OTHER' },
    } as never);
    await expect(handleSsoCallback({ code: 'c', state: stateFor() })).rejects.toThrow(/different organization/);
    expect(issueSessionSpy).not.toHaveBeenCalled();
  });

  it('enforces the domain allowlist on the ASSERTED email, not just discovery', async () => {
    oidcMocks.validateIdToken.mockResolvedValue(claims({ email: 'intruder@evil.dev' }));
    await expect(handleSsoCallback({ code: 'c', state: stateFor() })).rejects.toThrow(/domain is not allowed/);
  });

  it('links by verified email within the provider org when no identity exists yet', async () => {
    prismaMock.authIdentity.findUnique.mockResolvedValue(null as never);
    prismaMock.user.findUnique.mockResolvedValue({ id: 'u9', isActive: true, organizationId: 'org-1' } as never);

    await handleSsoCallback({ code: 'c', state: stateFor() });

    expect(prismaMock.user.create).not.toHaveBeenCalled();
    expect(prismaMock.authIdentity.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ userId: 'u9', externalSubject: 'ext-sub-1' }) }),
    );
    expect(issueSessionSpy).toHaveBeenCalled();
  });

  it('REFUSES linking to an existing account when the IdP has not verified the email (ATO armor)', async () => {
    prismaMock.authIdentity.findUnique.mockResolvedValue(null as never);
    prismaMock.user.findUnique.mockResolvedValue({ id: 'u9', isActive: true, organizationId: 'org-1' } as never);
    oidcMocks.validateIdToken.mockResolvedValue(claims({ email_verified: false }));

    await expect(handleSsoCallback({ code: 'c', state: stateFor() })).rejects.toThrow(/not verified this email/);
    expect(issueSessionSpy).not.toHaveBeenCalled();
    expect(prismaMock.authIdentity.create).not.toHaveBeenCalled();
  });

  it('refuses linking a same-email user from ANOTHER org', async () => {
    prismaMock.authIdentity.findUnique.mockResolvedValue(null as never);
    prismaMock.user.findUnique.mockResolvedValue({ id: 'u9', isActive: true, organizationId: 'org-OTHER' } as never);
    await expect(handleSsoCallback({ code: 'c', state: stateFor() })).rejects.toThrow(/different organization/);
  });

  it('JIT-provisions a new user (mapped role, unusable password, audited, identity linked)', async () => {
    prismaMock.identityProvider.findUnique.mockResolvedValue({
      ...PROVIDER,
      roleMapping: { default: 'PRODUCT_MANAGER' },
    } as never);
    prismaMock.authIdentity.findUnique.mockResolvedValue(null as never);
    prismaMock.user.findUnique.mockResolvedValue(null as never);
    prismaMock.user.create.mockResolvedValue({ id: 'new-u', organizationId: 'org-1' } as never);

    await handleSsoCallback({ code: 'c', state: stateFor() });

    expect(prismaMock.user.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          email: 'dev@exargen.in',
          role: UserRole.PRODUCT_MANAGER,
          organizationId: 'org-1',
          passwordHash: '$2b$12$unusable',
        }),
      }),
    );
    expect(logActivitySpy).toHaveBeenCalledWith(expect.objectContaining({ action: 'sso_user_provisioned' }));
    expect(prismaMock.authIdentity.create).toHaveBeenCalled();
    expect(issueSessionSpy).toHaveBeenCalled();
  });

  it('refuses a brand-new identity when JIT provisioning is off', async () => {
    prismaMock.identityProvider.findUnique.mockResolvedValue({ ...PROVIDER, jitProvisioning: false } as never);
    prismaMock.authIdentity.findUnique.mockResolvedValue(null as never);
    prismaMock.user.findUnique.mockResolvedValue(null as never);
    await expect(handleSsoCallback({ code: 'c', state: stateFor() })).rejects.toThrow(/provisioning is disabled/);
    expect(prismaMock.user.create).not.toHaveBeenCalled();
  });

  it('refuses when the IdP omits the email claim', async () => {
    oidcMocks.validateIdToken.mockResolvedValue(claims({ email: undefined }));
    await expect(handleSsoCallback({ code: 'c', state: stateFor() })).rejects.toThrow(/did not supply an email/);
  });
});

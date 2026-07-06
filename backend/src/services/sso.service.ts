/**
 * SSO service (PR2) — the OIDC login path, built on the raw-HTTP relying
 * party in integrations/oidc.ts.
 *
 * Flow (authorization code, backend-driven):
 *   1. discover  — email domain → the org's enabled OIDC provider (public,
 *                  reveals only {id, name}).
 *   2. start     — mint a signed state (10 min, HS256 on our own secret,
 *                  carrying providerId + nonce) and 302 the browser to the
 *                  IdP's authorization endpoint.
 *   3. callback  — verify state, exchange the code, validate the ID token
 *                  (signature/iss/aud/exp/nonce), enforce the domain
 *                  allowlist, resolve-or-JIT-provision the user via
 *                  AuthIdentity, then mint a session through the SAME
 *                  issueSession() password login uses. The handler sets the
 *                  usual refresh cookie and bounces to the SPA — no tokens in
 *                  URLs, and the SPA's boot refresh picks the session up.
 *
 * Security posture:
 *   - The client secret is never stored: `clientSecretRef` names an env var.
 *   - JIT role mapping has a privilege ceiling — it can NEVER mint
 *     SUPER_ADMIN; elevation stays a deliberate in-product action.
 *   - SSO-minted users get a random unusable password hash, so the password
 *     path is closed for them by default (break-glass stays possible by an
 *     admin setting a password explicitly).
 *   - Cross-org rules mirror tenancy: identities resolve only into the
 *     provider's organization; a same-email user in ANOTHER org is refused,
 *     never linked.
 */
import jwt from 'jsonwebtoken';
import { randomUUID, randomBytes } from 'crypto';
import { UserRole, type IdentityProvider } from '@prisma/client';
import prisma from '../config/database';
import { env } from '../config/env';
import { normalizeEmail } from '../utils/email';
import { hashPassword } from '../utils/password';
import { UnauthorizedError, ForbiddenError, NotFoundError, ValidationError } from '../utils/errors';
import { securityLogger } from '../lib/logger';
import { fetchDiscovery, buildAuthorizationUrl, exchangeCode, validateIdToken } from '../integrations/oidc';
import { issueSession } from './auth.service';
import { logActivity } from './activity.service';

// ─── URLs ───────────────────────────────────────────────────────────────────

/** The redirect_uri registered with the IdP — always the backend's own URL. */
export function ssoCallbackUrl(): string {
  const base = env.BACKEND_PUBLIC_URL ?? `http://localhost:${env.PORT}`;
  return `${base.replace(/\/$/, '')}/api/v1/auth/sso/callback`;
}

/** Where the browser lands after the callback — the SPA (first CORS origin). */
export function frontendReturnUrl(): string {
  return env.CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean)[0] ?? 'http://localhost:5173';
}

// ─── Signed state (CSRF + nonce carrier) ────────────────────────────────────
// HS256 on our own access secret with a dedicated aud, 10-minute lifetime.
// Stateless by design: nothing to store or sweep, and a replayed state is
// bounded by the IdP's single-use code anyway.

const STATE_AUD = 'lumey-sso-state';
const STATE_TTL = '10m';

interface SsoState {
  pid: string; // providerId
  nonce: string;
}

function signState(state: SsoState): string {
  return jwt.sign({ ...state, aud: STATE_AUD }, env.JWT_ACCESS_SECRET, {
    algorithm: 'HS256',
    expiresIn: STATE_TTL,
  });
}

function verifyState(token: string): SsoState {
  try {
    const payload = jwt.verify(token, env.JWT_ACCESS_SECRET, {
      algorithms: ['HS256'],
      audience: STATE_AUD,
    }) as jwt.JwtPayload & SsoState;
    if (!payload.pid || !payload.nonce) throw new Error('malformed');
    return { pid: payload.pid, nonce: payload.nonce };
  } catch {
    throw new UnauthorizedError('SSO state invalid or expired — start again');
  }
}

// ─── Provider resolution ────────────────────────────────────────────────────

/**
 * Public discovery: which provider (if any) handles this email's domain?
 * Reveals only {id, name} — never issuer/client details.
 */
export async function discoverSsoProvider(email: string): Promise<{ id: string; name: string } | null> {
  const domain = normalizeEmail(email).split('@')[1];
  if (!domain) throw new ValidationError('A full email address is required');
  const provider = await prisma.identityProvider.findFirst({
    where: { isEnabled: true, type: 'OIDC', domains: { has: domain } },
    select: { id: true, name: true },
  });
  return provider;
}

async function loadEnabledProvider(providerId: string): Promise<IdentityProvider> {
  const provider = await prisma.identityProvider.findUnique({ where: { id: providerId } });
  if (!provider || !provider.isEnabled) throw new NotFoundError('Identity provider not found');
  if (provider.type !== 'OIDC') throw new ValidationError('Only OIDC providers support login today');
  return provider;
}

function resolveClientSecret(provider: IdentityProvider): string {
  // clientSecretRef NAMES an env var — the secret itself never touches the DB.
  const ref = provider.clientSecretRef ?? '';
  const secret = ref ? process.env[ref] : undefined;
  if (!secret) {
    throw new ValidationError(`Identity provider secret env (${ref || 'clientSecretRef'}) is not set`);
  }
  return secret;
}

function providerIssuerSource(provider: IdentityProvider): string {
  const source = provider.discoveryUrl ?? provider.issuer;
  if (!source) throw new ValidationError('Identity provider has no issuer/discoveryUrl configured');
  return source;
}

// ─── 2. Start ───────────────────────────────────────────────────────────────

/** Build the IdP authorization redirect for a provider. */
export async function startSso(providerId: string): Promise<string> {
  const provider = await loadEnabledProvider(providerId);
  if (!provider.clientId) throw new ValidationError('Identity provider has no clientId configured');
  const discovery = await fetchDiscovery(providerIssuerSource(provider));
  const nonce = randomUUID();
  const state = signState({ pid: provider.id, nonce });
  return buildAuthorizationUrl(discovery, {
    clientId: provider.clientId,
    redirectUri: ssoCallbackUrl(),
    state,
    nonce,
  });
}

// ─── 3. Callback ────────────────────────────────────────────────────────────

/**
 * Role mapping with a privilege ceiling. Shape (stored on the provider):
 *   { "default": "ENGINEER", "groups": { "idp-group-name": "ROLE" } }
 * First matching group wins; falls back to default; falls back to ENGINEER.
 * SUPER_ADMIN can never be minted by mapping.
 */
export function resolveMappedRole(roleMapping: unknown, groups: string[] | undefined): UserRole {
  const mapping = (roleMapping ?? {}) as { default?: string; groups?: Record<string, string> };
  const assignable = new Set<string>([UserRole.ADMIN, UserRole.PRODUCT_MANAGER, UserRole.ENGINEER, UserRole.CLIENT]);
  for (const g of groups ?? []) {
    const mapped = mapping.groups?.[g];
    if (mapped && assignable.has(mapped)) return mapped as UserRole;
  }
  if (mapping.default && assignable.has(mapping.default)) return mapping.default as UserRole;
  return UserRole.ENGINEER;
}

export async function handleSsoCallback(
  input: { code: string; state: string },
  context: { userAgent?: string; ip?: string } = {},
) {
  const { pid, nonce } = verifyState(input.state);
  const provider = await loadEnabledProvider(pid);
  if (!provider.clientId) throw new ValidationError('Identity provider has no clientId configured');

  const discovery = await fetchDiscovery(providerIssuerSource(provider));
  const { idToken } = await exchangeCode(discovery, {
    code: input.code,
    redirectUri: ssoCallbackUrl(),
    clientId: provider.clientId,
    clientSecret: resolveClientSecret(provider),
  });
  const claims = await validateIdToken(idToken, {
    jwksUri: discovery.jwks_uri,
    // Pin the issuer to the admin-configured value when present; the
    // discovery document's self-declared issuer is the fallback.
    issuer: provider.issuer ?? discovery.issuer,
    clientId: provider.clientId,
    nonce,
  });

  const email = typeof claims.email === 'string' ? normalizeEmail(claims.email) : null;
  if (!email) throw new UnauthorizedError('Identity provider did not supply an email');
  // OIDC `email_verified` is optional; treat only an explicit `true` (or the
  // boolean-in-a-string some IdPs send) as verified. Used below to gate LINKING
  // to a pre-existing local account — an unverified email must not silently
  // adopt someone else's password account (account-takeover armor).
  const emailVerified = claims.email_verified === true || claims.email_verified === 'true';

  // Domain allowlist — the same list that routed discovery gates the assertion.
  const domain = email.split('@')[1];
  if (provider.domains.length > 0 && !provider.domains.includes(domain)) {
    securityLogger.warn({ event: 'sso_domain_rejected', providerId: provider.id, email, ip: context.ip }, 'sso domain rejected');
    throw new ForbiddenError('This email domain is not allowed for SSO');
  }

  // Resolve the principal: linked identity first, then JIT provisioning.
  const existingIdentity = await prisma.authIdentity.findUnique({
    where: { providerId_externalSubject: { providerId: provider.id, externalSubject: claims.sub } },
    include: { user: true },
  });

  let user = existingIdentity?.user ?? null;

  if (user) {
    if (!user.isActive) throw new UnauthorizedError('Account is deactivated');
    if (user.organizationId !== provider.organizationId) {
      // A provider can only ever log users into ITS org. This state means
      // the user was moved across orgs after linking — refuse, loudly.
      securityLogger.warn({ event: 'sso_cross_org_refused', userId: user.id, providerId: provider.id }, 'sso cross-org refused');
      throw new ForbiddenError('Account belongs to a different organization');
    }
    await prisma.authIdentity.update({
      where: { id: existingIdentity!.id },
      data: { lastLoginAt: new Date(), externalEmail: email },
    });
  } else {
    // No linked identity. Try linking by verified email WITHIN the provider's
    // org; otherwise JIT-provision a fresh user (if the provider allows it).
    const byEmail = await prisma.user.findUnique({ where: { email } });
    if (byEmail && byEmail.organizationId !== provider.organizationId) {
      securityLogger.warn({ event: 'sso_cross_org_refused', userId: byEmail.id, providerId: provider.id }, 'sso cross-org refused');
      throw new ForbiddenError('Account belongs to a different organization');
    }

    if (byEmail) {
      if (!byEmail.isActive) throw new UnauthorizedError('Account is deactivated');
      // Linking to an EXISTING account requires a verified email — otherwise an
      // attacker who set the victim's (unconfirmed) address at the IdP could
      // adopt the victim's Lumey account.
      if (!emailVerified) {
        securityLogger.warn({ event: 'sso_unverified_email_link_refused', userId: byEmail.id, providerId: provider.id }, 'sso link refused: email not verified');
        throw new ForbiddenError('Your identity provider has not verified this email address. Contact your administrator.');
      }
      user = byEmail;
    } else {
      if (!provider.jitProvisioning) {
        throw new ForbiddenError('No account exists for this identity and provisioning is disabled');
      }
      const role = resolveMappedRole(provider.roleMapping, claims.groups);
      // Random unusable password — the SSO identity IS the credential.
      const passwordHash = await hashPassword(randomBytes(32).toString('hex'));
      user = await prisma.user.create({
        data: {
          email,
          name: (typeof claims.name === 'string' && claims.name) || (claims.preferred_username as string) || email.split('@')[0],
          passwordHash,
          role,
          organizationId: provider.organizationId,
        },
      });
      await logActivity({
        userId: user.id,
        action: 'sso_user_provisioned',
        targetType: 'user',
        targetId: user.id,
        details: { providerId: provider.id, providerName: provider.name, role },
      });
    }

    await prisma.authIdentity.create({
      data: {
        providerId: provider.id,
        userId: user.id,
        externalSubject: claims.sub,
        externalEmail: email,
        lastLoginAt: new Date(),
      },
    });
  }

  return issueSession(user, context, { event: 'sso_login_success' });
}

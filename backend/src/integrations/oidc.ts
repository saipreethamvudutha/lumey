/**
 * OIDC relying-party primitives (PR2) — raw HTTP + node:crypto, no vendor SDK,
 * matching the rest of Lumey's integration layer (ModelClient, GitHub).
 *
 * Implements the pieces of the authorization-code flow Lumey needs:
 *   - discovery        (RFC 8414 / OIDC Discovery well-known document)
 *   - authorization URL construction (state + nonce)
 *   - code → token exchange (client_secret_post)
 *   - ID-token validation: RS256 signature via the issuer's JWKS
 *     (crypto.createPublicKey({format:'jwk'}) — core Node, no jwks lib),
 *     plus iss / aud / exp / nonce checks via the pinned-algorithm verify.
 *
 * Everything network-facing is bounded (10s) and throws a typed OidcError
 * with a caller-safe message — raw IdP responses never reach the client.
 */
import { createPublicKey } from 'node:crypto';
import jwt from 'jsonwebtoken';

const FETCH_TIMEOUT_MS = 10_000;

export class OidcError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'OidcError';
  }
}

export interface OidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

export interface OidcClaims {
  sub: string;
  email?: string;
  name?: string;
  preferred_username?: string;
  /** Whether the IdP has verified the email — gates linking to existing accounts. */
  email_verified?: boolean | string;
  /** Groups/roles claim if the IdP sends one — feeds roleMapping. */
  groups?: string[];
  [claim: string]: unknown;
}

async function fetchJson(url: string, init?: RequestInit): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (err) {
    throw new OidcError(`Identity provider unreachable`, err);
  }
  if (!res.ok) {
    throw new OidcError(`Identity provider returned ${res.status}`);
  }
  try {
    return await res.json();
  } catch (err) {
    throw new OidcError('Identity provider returned invalid JSON', err);
  }
}

/**
 * Fetch the discovery document. Accepts either the issuer base URL (the
 * `.well-known/openid-configuration` suffix is appended) or the full
 * discovery URL (used as-is).
 */
export async function fetchDiscovery(issuerOrDiscoveryUrl: string): Promise<OidcDiscovery> {
  const url = issuerOrDiscoveryUrl.includes('/.well-known/')
    ? issuerOrDiscoveryUrl
    : `${issuerOrDiscoveryUrl.replace(/\/$/, '')}/.well-known/openid-configuration`;
  const doc = (await fetchJson(url)) as Partial<OidcDiscovery>;
  for (const field of ['issuer', 'authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
    if (typeof doc[field] !== 'string' || !doc[field]) {
      throw new OidcError(`Discovery document missing ${field}`);
    }
  }
  return doc as OidcDiscovery;
}

/** The IdP-bound redirect that starts the flow. openid+email+profile scope. */
export function buildAuthorizationUrl(
  discovery: OidcDiscovery,
  opts: { clientId: string; redirectUri: string; state: string; nonce: string; scopes?: string[] },
): string {
  const url = new URL(discovery.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', opts.clientId);
  url.searchParams.set('redirect_uri', opts.redirectUri);
  url.searchParams.set('scope', (opts.scopes ?? ['openid', 'email', 'profile']).join(' '));
  url.searchParams.set('state', opts.state);
  url.searchParams.set('nonce', opts.nonce);
  return url.toString();
}

/** Exchange the authorization code for tokens (client_secret_post). */
export async function exchangeCode(
  discovery: OidcDiscovery,
  opts: { code: string; redirectUri: string; clientId: string; clientSecret: string },
): Promise<{ idToken: string }> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: opts.code,
    redirect_uri: opts.redirectUri,
    client_id: opts.clientId,
    client_secret: opts.clientSecret,
  });
  const json = (await fetchJson(discovery.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  })) as { id_token?: string };
  if (!json.id_token) throw new OidcError('Token response missing id_token');
  return { idToken: json.id_token };
}

// ─── JWKS → PEM, with a small per-URI cache ────────────────────────────────
// Key rotation at the IdP mints a new `kid`; a cache miss on kid refetches, so
// rotation works without a TTL dance. Entries do expire (5 min) anyway so a
// *removed* key can't verify forever.

interface Jwk {
  kid?: string;
  kty: string;
  use?: string;
  [k: string]: unknown;
}
const jwksCache = new Map<string, { fetchedAt: number; keys: Jwk[] }>();
const JWKS_TTL_MS = 5 * 60 * 1000;

async function getSigningKeyPem(jwksUri: string, kid: string | undefined): Promise<string> {
  const cached = jwksCache.get(jwksUri);
  let keys = cached && Date.now() - cached.fetchedAt < JWKS_TTL_MS ? cached.keys : null;

  const findKey = (list: Jwk[]) =>
    list.find((k) => k.kty === 'RSA' && (k.use === undefined || k.use === 'sig') && (kid === undefined || k.kid === kid));

  let jwk = keys ? findKey(keys) : undefined;
  if (!jwk) {
    // Miss (cold, expired, or unknown kid → possible rotation): refetch once.
    const doc = (await fetchJson(jwksUri)) as { keys?: Jwk[] };
    keys = Array.isArray(doc.keys) ? doc.keys : [];
    jwksCache.set(jwksUri, { fetchedAt: Date.now(), keys });
    jwk = findKey(keys);
  }
  if (!jwk) throw new OidcError('No matching signing key in the provider JWKS');

  try {
    return createPublicKey({ key: jwk as never, format: 'jwk' })
      .export({ type: 'spki', format: 'pem' })
      .toString();
  } catch (err) {
    throw new OidcError('Provider JWKS key could not be parsed', err);
  }
}

/** Test hook — drop cached JWKS so tests can exercise cold paths. */
export function clearJwksCache(): void {
  jwksCache.clear();
}

/**
 * Full ID-token validation: RS256 signature against the issuer's JWKS +
 * iss / aud / exp (jwt.verify) + the nonce echo. Algorithm allowlist is
 * pinned to RS256 — the same alg-confusion armor as our own HS256 tokens.
 */
export async function validateIdToken(
  idToken: string,
  opts: { jwksUri: string; issuer: string; clientId: string; nonce: string },
): Promise<OidcClaims> {
  const decoded = jwt.decode(idToken, { complete: true });
  if (!decoded || typeof decoded === 'string') throw new OidcError('Malformed id_token');

  const pem = await getSigningKeyPem(opts.jwksUri, decoded.header.kid);

  let claims: jwt.JwtPayload;
  try {
    claims = jwt.verify(idToken, pem, {
      algorithms: ['RS256'],
      issuer: opts.issuer,
      audience: opts.clientId,
    }) as jwt.JwtPayload;
  } catch (err) {
    throw new OidcError('id_token failed validation', err);
  }

  if (!claims.sub) throw new OidcError('id_token missing sub');
  if (claims.nonce !== opts.nonce) throw new OidcError('id_token nonce mismatch');

  return claims as OidcClaims;
}

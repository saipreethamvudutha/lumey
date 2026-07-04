/**
 * OIDC integration tests — run against a REAL local HTTP "IdP" (node:http on
 * an ephemeral port) serving discovery + JWKS + token endpoints, with tokens
 * signed by a locally generated RSA key. Exercises the actual network path,
 * JWK→PEM conversion, and jwt.verify — not mocks of them.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import jwt from 'jsonwebtoken';
import {
  fetchDiscovery,
  buildAuthorizationUrl,
  exchangeCode,
  validateIdToken,
  clearJwksCache,
  OidcError,
} from './oidc';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const { publicKey: rogueKey, privateKey: roguePrivate } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = 'test-key-1';

let server: http.Server;
let base: string; // http://127.0.0.1:<port>
let tokenResponse: Record<string, unknown> = {};
let jwksKeys: unknown[] = [];

function jwkFor(key: typeof publicKey, kid: string) {
  return { ...(key.export({ format: 'jwk' }) as object), kid, use: 'sig', alg: 'RS256' };
}

function signIdToken(claims: Record<string, unknown>, opts: { kid?: string; key?: typeof privateKey } = {}) {
  return jwt.sign(claims, opts.key ?? privateKey, {
    algorithm: 'RS256',
    keyid: opts.kid ?? KID,
    expiresIn: '5m',
  });
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = req.url ?? '';
    res.setHeader('Content-Type', 'application/json');
    if (url.startsWith('/.well-known/openid-configuration')) {
      res.end(JSON.stringify({
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        jwks_uri: `${base}/jwks`,
      }));
    } else if (url.startsWith('/jwks')) {
      res.end(JSON.stringify({ keys: jwksKeys }));
    } else if (url.startsWith('/token')) {
      res.end(JSON.stringify(tokenResponse));
    } else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

beforeEach(() => {
  clearJwksCache();
  jwksKeys = [jwkFor(publicKey, KID)];
  tokenResponse = {};
});

describe('fetchDiscovery', () => {
  it('appends the well-known suffix to an issuer base and validates required fields', async () => {
    const d = await fetchDiscovery(base);
    expect(d.issuer).toBe(base);
    expect(d.token_endpoint).toBe(`${base}/token`);
    expect(d.jwks_uri).toBe(`${base}/jwks`);
  });

  it('throws a typed OidcError for an unreachable provider', async () => {
    await expect(fetchDiscovery('http://127.0.0.1:1')).rejects.toBeInstanceOf(OidcError);
  });
});

describe('buildAuthorizationUrl', () => {
  it('carries response_type=code, client, redirect, scope, state, nonce', async () => {
    const d = await fetchDiscovery(base);
    const url = new URL(buildAuthorizationUrl(d, {
      clientId: 'lumey', redirectUri: 'http://app/cb', state: 'st1', nonce: 'n1',
    }));
    expect(url.pathname).toBe('/authorize');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('lumey');
    expect(url.searchParams.get('redirect_uri')).toBe('http://app/cb');
    expect(url.searchParams.get('scope')).toBe('openid email profile');
    expect(url.searchParams.get('state')).toBe('st1');
    expect(url.searchParams.get('nonce')).toBe('n1');
  });
});

describe('exchangeCode', () => {
  it('returns the id_token from the token endpoint', async () => {
    const d = await fetchDiscovery(base);
    tokenResponse = { id_token: 'the-token', access_token: 'ignored' };
    const { idToken } = await exchangeCode(d, {
      code: 'c1', redirectUri: 'http://app/cb', clientId: 'lumey', clientSecret: 's3cret',
    });
    expect(idToken).toBe('the-token');
  });

  it('throws when the token response has no id_token', async () => {
    const d = await fetchDiscovery(base);
    tokenResponse = { access_token: 'only' };
    await expect(
      exchangeCode(d, { code: 'c1', redirectUri: 'http://app/cb', clientId: 'lumey', clientSecret: 's' }),
    ).rejects.toThrow(/missing id_token/);
  });
});

describe('validateIdToken', () => {
  const valid = () => signIdToken({ iss: base, aud: 'lumey', sub: 'user-123', email: 'a@b.co', nonce: 'n1' });

  it('accepts a properly signed token and returns the claims', async () => {
    const claims = await validateIdToken(valid(), { jwksUri: `${base}/jwks`, issuer: base, clientId: 'lumey', nonce: 'n1' });
    expect(claims.sub).toBe('user-123');
    expect(claims.email).toBe('a@b.co');
  });

  it('rejects a token signed by a DIFFERENT key (rogue issuer)', async () => {
    const rogue = signIdToken({ iss: base, aud: 'lumey', sub: 'x', nonce: 'n1' }, { key: roguePrivate, kid: KID });
    await expect(
      validateIdToken(rogue, { jwksUri: `${base}/jwks`, issuer: base, clientId: 'lumey', nonce: 'n1' }),
    ).rejects.toThrow(/failed validation/);
  });

  it('rejects wrong audience, wrong issuer, and nonce mismatch', async () => {
    const wrongAud = signIdToken({ iss: base, aud: 'not-lumey', sub: 'x', nonce: 'n1' });
    await expect(validateIdToken(wrongAud, { jwksUri: `${base}/jwks`, issuer: base, clientId: 'lumey', nonce: 'n1' }))
      .rejects.toThrow(/failed validation/);

    const wrongIss = signIdToken({ iss: 'http://evil', aud: 'lumey', sub: 'x', nonce: 'n1' });
    await expect(validateIdToken(wrongIss, { jwksUri: `${base}/jwks`, issuer: base, clientId: 'lumey', nonce: 'n1' }))
      .rejects.toThrow(/failed validation/);

    const wrongNonce = signIdToken({ iss: base, aud: 'lumey', sub: 'x', nonce: 'OTHER' });
    await expect(validateIdToken(wrongNonce, { jwksUri: `${base}/jwks`, issuer: base, clientId: 'lumey', nonce: 'n1' }))
      .rejects.toThrow(/nonce mismatch/);
  });

  it('rejects an alg-none / HS256 downgrade attempt', async () => {
    // HS256 signed with the PUBLIC key as the HMAC secret — the classic
    // RS/HS confusion attack. The pinned RS256 allowlist must refuse it.
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const hs = jwt.sign({ iss: base, aud: 'lumey', sub: 'x', nonce: 'n1' }, pem, { algorithm: 'HS256', keyid: KID });
    await expect(validateIdToken(hs, { jwksUri: `${base}/jwks`, issuer: base, clientId: 'lumey', nonce: 'n1' }))
      .rejects.toThrow(/failed validation/);
  });

  it('survives key rotation: unknown kid triggers a JWKS refetch', async () => {
    // Prime the cache with the OLD key set.
    await validateIdToken(valid(), { jwksUri: `${base}/jwks`, issuer: base, clientId: 'lumey', nonce: 'n1' });
    // Rotate: the IdP now serves a NEW key under a new kid; tokens use it.
    jwksKeys = [jwkFor(rogueKey, 'rotated-key')];
    const rotated = signIdToken({ iss: base, aud: 'lumey', sub: 'y', nonce: 'n1' }, { key: roguePrivate, kid: 'rotated-key' });
    const claims = await validateIdToken(rotated, { jwksUri: `${base}/jwks`, issuer: base, clientId: 'lumey', nonce: 'n1' });
    expect(claims.sub).toBe('y');
  });

  it('rejects an expired token', async () => {
    const expired = jwt.sign(
      { iss: base, aud: 'lumey', sub: 'x', nonce: 'n1' },
      privateKey,
      { algorithm: 'RS256', keyid: KID, expiresIn: '-1m' },
    );
    await expect(validateIdToken(expired, { jwksUri: `${base}/jwks`, issuer: base, clientId: 'lumey', nonce: 'n1' }))
      .rejects.toThrow(/failed validation/);
  });
});

/**
 * Mock OIDC identity provider — a tiny, standards-shaped IdP for verifying
 * Lumey's SSO flow locally without standing up Keycloak/Okta.
 *
 *   npx tsx scripts/mock-oidc.ts            # listens on :9400
 *   MOCK_OIDC_PORT=9500 MOCK_OIDC_EMAIL=me@example.dev npx tsx scripts/mock-oidc.ts
 *
 * Serves the four endpoints the relying party needs:
 *   GET  /.well-known/openid-configuration   discovery
 *   GET  /authorize                          auto-approves and 302s back with a code
 *   POST /token                              exchanges the code for an RS256 id_token
 *   GET  /jwks                               the signing key set
 *
 * The "user" is fixed per process (env-overridable). Codes are single-use and
 * expire in 5 minutes. THIS IS A DEV TOOL — it approves everyone by design.
 * Never deploy it.
 */
import http from 'node:http';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';

const PORT = Number(process.env.MOCK_OIDC_PORT ?? 9400);
const USER = {
  sub: process.env.MOCK_OIDC_SUB ?? 'mock-user-001',
  email: process.env.MOCK_OIDC_EMAIL ?? 'sso.dev@example.dev',
  name: process.env.MOCK_OIDC_NAME ?? 'SSO Dev',
};
const KID = 'mock-oidc-key-1';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...(publicKey.export({ format: 'jwk' }) as object), kid: KID, use: 'sig', alg: 'RS256' };

/** code → the authorize-time context the token endpoint must echo back. */
const codes = new Map<string, { clientId: string; nonce: string; issuedAt: number }>();
const CODE_TTL_MS = 5 * 60 * 1000;

function issuer(): string {
  return `http://127.0.0.1:${PORT}`;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', issuer());
  const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };

  if (url.pathname === '/.well-known/openid-configuration') {
    return send(200, {
      issuer: issuer(),
      authorization_endpoint: `${issuer()}/authorize`,
      token_endpoint: `${issuer()}/token`,
      jwks_uri: `${issuer()}/jwks`,
      response_types_supported: ['code'],
      id_token_signing_alg_values_supported: ['RS256'],
    });
  }

  if (url.pathname === '/jwks') {
    return send(200, { keys: [jwk] });
  }

  if (url.pathname === '/authorize') {
    const redirectUri = url.searchParams.get('redirect_uri');
    const state = url.searchParams.get('state') ?? '';
    const nonce = url.searchParams.get('nonce') ?? '';
    const clientId = url.searchParams.get('client_id') ?? '';
    if (!redirectUri) return send(400, { error: 'invalid_request' });
    const code = randomUUID();
    codes.set(code, { clientId, nonce, issuedAt: Date.now() });
    const back = new URL(redirectUri);
    back.searchParams.set('code', code);
    back.searchParams.set('state', state);
    console.log(`[mock-oidc] auto-approving ${USER.email} → ${back.origin}${back.pathname}`);
    res.writeHead(302, { Location: back.toString() });
    return res.end();
  }

  if (url.pathname === '/token' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const params = new URLSearchParams(body);
      const code = params.get('code') ?? '';
      const ctx = codes.get(code);
      codes.delete(code); // single-use
      if (!ctx || Date.now() - ctx.issuedAt > CODE_TTL_MS) {
        return send(400, { error: 'invalid_grant' });
      }
      const idToken = jwt.sign(
        { iss: issuer(), aud: ctx.clientId, ...USER, nonce: ctx.nonce },
        privateKey,
        { algorithm: 'RS256', keyid: KID, expiresIn: '5m' },
      );
      send(200, { id_token: idToken, access_token: randomUUID(), token_type: 'Bearer' });
    });
    return;
  }

  send(404, { error: 'not_found' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[mock-oidc] listening on ${issuer()} — user ${USER.email} (${USER.sub})`);
  console.log(`[mock-oidc] configure Lumey with: issuer=${issuer()} clientId=<anything> domains=[${USER.email.split('@')[1]}]`);
});

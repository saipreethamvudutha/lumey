import { z } from 'zod';
import { registry, ErrorResponse, successEnvelope } from './registry';

/**
 * OpenAPI specs for the SSO / identity endpoints (PR2): the public OIDC login
 * flow, the org's IdP configuration CRUD, and the SCIM provisioning surface.
 */

const IdpSchema = z
  .object({
    id: z.string().uuid(),
    type: z.enum(['OIDC', 'SAML']),
    name: z.string().openapi({ example: 'Exargen Keycloak' }),
    issuer: z.string().nullable().openapi({ example: 'https://keycloak.exargen.in/realms/exargen' }),
    discoveryUrl: z.string().nullable(),
    clientId: z.string().nullable(),
    clientSecretRef: z.string().nullable().openapi({
      description: 'The NAME of the backend env var holding the client secret — never the secret itself.',
      example: 'KEYCLOAK_CLIENT_SECRET',
    }),
    domains: z.array(z.string()).openapi({ example: ['exargen.in'] }),
    jitProvisioning: z.boolean(),
    roleMapping: z.record(z.unknown()).openapi({
      description: 'JIT role mapping: { "default": ROLE, "groups": { "idp-group": ROLE } }. SUPER_ADMIN can never be minted.',
    }),
    isEnabled: z.boolean(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi('IdentityProvider');

registry.registerPath({
  method: 'get',
  path: '/auth/sso/discover',
  tags: ['SSO'],
  summary: 'Which identity provider (if any) handles this email domain?',
  request: { query: z.object({ email: z.string().email() }) },
  responses: {
    200: {
      description: 'The matching provider (id + name only) or null',
      content: { 'application/json': { schema: successEnvelope(z.object({ provider: z.object({ id: z.string(), name: z.string() }).nullable() })) } },
    },
  },
});

registry.registerPath({
  method: 'get',
  path: '/auth/sso/{providerId}/start',
  tags: ['SSO'],
  summary: 'Begin the OIDC flow — 302 to the identity provider',
  request: { params: z.object({ providerId: z.string().uuid() }) },
  responses: {
    302: { description: "Redirect to the IdP's authorization endpoint (state + nonce bound)" },
  },
});

registry.registerPath({
  method: 'get',
  path: '/auth/sso/callback',
  tags: ['SSO'],
  summary: 'OIDC redirect URI — completes login, sets the refresh cookie, bounces to the app',
  request: { query: z.object({ code: z.string().optional(), state: z.string().optional(), error: z.string().optional() }) },
  responses: {
    302: { description: 'Redirect to the SPA login with ?sso=success or ?sso=error (details only in server logs)' },
  },
});

registry.registerPath({
  method: 'get',
  path: '/organization/identity-providers',
  tags: ['Organization'],
  summary: "List the org's identity providers (SUPER_ADMIN)",
  security: [{ BearerAuth: [] }],
  responses: {
    200: { description: 'Providers (secrets are env-var names only)', content: { 'application/json': { schema: successEnvelope(z.array(IdpSchema)) } } },
    403: { description: 'Requires SUPER_ADMIN', content: { 'application/json': { schema: ErrorResponse } } },
  },
});

registry.registerPath({
  method: 'post',
  path: '/organization/identity-providers',
  tags: ['Organization'],
  summary: 'Create an identity provider (SUPER_ADMIN)',
  security: [{ BearerAuth: [] }],
  request: {
    body: { content: { 'application/json': { schema: IdpSchema.omit({ id: true, createdAt: true, updatedAt: true }).partial().extend({ name: z.string() }) } } },
  },
  responses: {
    201: { description: 'Created', content: { 'application/json': { schema: successEnvelope(IdpSchema) } } },
    403: { description: 'Requires SUPER_ADMIN', content: { 'application/json': { schema: ErrorResponse } } },
  },
});

// SCIM is documented as a surface pointer — its wire format is RFC 7643/7644,
// not Lumey's envelope, so we note it rather than duplicate the RFC here.
registry.registerPath({
  method: 'post',
  path: '/../scim/v2/Users',
  tags: ['SCIM'],
  summary: 'SCIM 2.0 provisioning (create/read/replace/patch Users) — RFC 7644 wire format',
  description:
    'Mounted at /scim/v2 (outside /api/v1). Bearer-token gated via LUMEY_SCIM_TOKEN; the whole surface answers 404 when unset. ' +
    'Supports POST /Users, GET /Users?filter=userName eq "…", GET/PUT/PATCH /Users/{id}. Deactivation bumps tokenVersion (kills live sessions).',
  responses: { 201: { description: 'SCIM User resource (urn:ietf:params:scim:schemas:core:2.0:User)' } },
});

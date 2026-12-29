import { z } from 'zod';
import { registry, ErrorResponse, successEnvelope } from './registry';

/**
 * OpenAPI specs for the organization / tenancy endpoints (PR1). The org is
 * always the CALLER's org — there is no /organizations/:id — so the docs
 * describe a boundary, not a directory.
 */

const OrganizationSchema = z
  .object({
    id: z.guid(),
    name: z.string().openapi({ example: 'Acme' }),
    slug: z.string().openapi({ example: 'acme' }),
    status: z.enum(['ACTIVE', 'SUSPENDED']),
    settings: z.record(z.string(), z.unknown()),
    createdAt: z.string().datetime(),
    counts: z.object({
      users: z.number().int(),
      projects: z.number().int(),
      agents: z.number().int(),
    }),
  })
  .openapi('Organization', {
    description: "The caller's organization — Lumey's outer tenant boundary.",
  });

const EntitlementSchema = z
  .object({
    moduleKey: z.string().openapi({ example: 'agent-runtime' }),
    enabled: z.boolean(),
    source: z.enum(['db', 'env']).openapi({
      description: "'db' = explicit org row; 'env' = falling back to the LUMEY_DISABLED_MODULES default.",
    }),
  })
  .openapi('OrganizationEntitlement');

registry.registerPath({
  method: 'get',
  path: '/organization',
  tags: ['Organization'],
  summary: "Get the caller's organization",
  security: [{ BearerAuth: [] }],
  responses: {
    200: { description: 'The organization with usage counts', content: { 'application/json': { schema: successEnvelope(OrganizationSchema) } } },
    401: { description: 'Not authenticated', content: { 'application/json': { schema: ErrorResponse } } },
  },
});

registry.registerPath({
  method: 'patch',
  path: '/organization',
  tags: ['Organization'],
  summary: 'Rename the organization / adjust settings (SUPER_ADMIN)',
  security: [{ BearerAuth: [] }],
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            name: z.string().min(1).max(120).optional(),
            settings: z.record(z.string(), z.unknown()).optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: { description: 'Updated organization', content: { 'application/json': { schema: successEnvelope(OrganizationSchema.omit({ counts: true, createdAt: true })) } } },
    403: { description: 'Requires SUPER_ADMIN', content: { 'application/json': { schema: ErrorResponse } } },
  },
});

registry.registerPath({
  method: 'get',
  path: '/organization/entitlements',
  tags: ['Organization'],
  summary: 'Effective module entitlements (DB-row-first, env fallback) (SUPER_ADMIN)',
  security: [{ BearerAuth: [] }],
  responses: {
    200: { description: 'One row per known module key', content: { 'application/json': { schema: successEnvelope(z.array(EntitlementSchema)) } } },
    403: { description: 'Requires SUPER_ADMIN', content: { 'application/json': { schema: ErrorResponse } } },
  },
});

registry.registerPath({
  method: 'put',
  path: '/organization/entitlements/{moduleKey}',
  tags: ['Organization'],
  summary: 'Enable/disable a module for the organization (SUPER_ADMIN)',
  security: [{ BearerAuth: [] }],
  request: {
    params: z.object({ moduleKey: z.string().openapi({ example: 'comments' }) }),
    body: { content: { 'application/json': { schema: z.object({ enabled: z.boolean() }) } } },
  },
  responses: {
    200: { description: 'The upserted entitlement row', content: { 'application/json': { schema: successEnvelope(EntitlementSchema.omit({ source: true })) } } },
    403: { description: 'Requires SUPER_ADMIN', content: { 'application/json': { schema: ErrorResponse } } },
  },
});

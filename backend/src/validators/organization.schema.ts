import { z } from 'zod';

// The shared validate() middleware parses `{ body, query, params }` — schemas
// here wrap their payload accordingly (same convention as project.schema).

/** PATCH /organization — rename / adjust settings / concurrency cap. Slug is identity: not editable. */
export const updateOrganizationSchema = z.object({
  body: z
    .object({
      name: z.string().trim().min(1, 'Name is required').max(120).optional(),
      // Free-form org-level knobs; kept shallow so this can't become a
      // dumping ground (the global JSON body cap also applies).
      settings: z.record(z.string(), z.unknown()).optional(),
      // Fair-share guardrail: max live agent runs across the org. null clears
      // it (unlimited). The service re-validates; this must be DECLARED here or
      // zod's strip mode silently drops it (the bug that made the org-cap UI a
      // no-op: a cap-only body also failed the refine below).
      maxConcurrentRuns: z.number().int().min(1).max(10_000).nullable().optional(),
    })
    .refine((d) => d.name !== undefined || d.settings !== undefined || d.maxConcurrentRuns !== undefined, {
      message: 'Provide name, settings, and/or maxConcurrentRuns',
    }),
});

/** PUT /organization/entitlements/:moduleKey */
export const setEntitlementSchema = z.object({
  body: z.object({ enabled: z.boolean() }),
  params: z.object({ moduleKey: z.string().min(1) }),
});

// ─── Identity providers (PR2) ───────────────────────────────────────────────

const idpBody = z.object({
  type: z.enum(['OIDC', 'SAML']).optional(),
  name: z.string().trim().min(1).max(120).optional(),
  issuer: z.string().url().nullish(),
  discoveryUrl: z.string().url().nullish(),
  clientId: z.string().trim().min(1).max(200).nullish(),
  // An env-var NAME (resolved on the backend host) — never a secret value.
  clientSecretRef: z.string().trim().max(200).regex(/^[A-Z0-9_]*$/, 'Must be an ENV_VAR_NAME').nullish(),
  domains: z.array(z.string().trim().min(1).max(253)).max(20).optional(),
  jitProvisioning: z.boolean().optional(),
  roleMapping: z.record(z.string(), z.unknown()).optional(),
  isEnabled: z.boolean().optional(),
});

export const createIdpSchema = z.object({
  body: idpBody.extend({ name: z.string().trim().min(1).max(120) }),
});

export const updateIdpSchema = z.object({
  body: idpBody,
  params: z.object({ id: z.guid() }),
});

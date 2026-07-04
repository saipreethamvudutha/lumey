import { z } from 'zod';

// The shared validate() middleware parses `{ body, query, params }` — schemas
// here wrap their payload accordingly (same convention as project.schema).

/** PATCH /organization — rename / adjust settings. Slug is identity: not editable. */
export const updateOrganizationSchema = z.object({
  body: z
    .object({
      name: z.string().trim().min(1, 'Name is required').max(120).optional(),
      // Free-form org-level knobs; kept shallow so this can't become a
      // dumping ground (the global JSON body cap also applies).
      settings: z.record(z.unknown()).optional(),
    })
    .refine((d) => d.name !== undefined || d.settings !== undefined, {
      message: 'Provide name and/or settings',
    }),
});

/** PUT /organization/entitlements/:moduleKey */
export const setEntitlementSchema = z.object({
  body: z.object({ enabled: z.boolean() }),
  params: z.object({ moduleKey: z.string().min(1) }),
});

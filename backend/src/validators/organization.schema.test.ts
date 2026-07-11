/**
 * Regression for the org-cap no-op bug: `maxConcurrentRuns` was never declared
 * in updateOrganizationSchema, so zod's strip mode silently dropped it AND a
 * cap-only body failed the "Provide name and/or settings" refine — making the
 * OrganizationPage cap control a no-op end to end. These pin the contract.
 */
import { describe, it, expect } from 'vitest';
import { updateOrganizationSchema } from './organization.schema';

const parse = (body: unknown) => updateOrganizationSchema.safeParse({ body });

describe('updateOrganizationSchema — maxConcurrentRuns', () => {
  it('accepts a cap-only body and PRESERVES the field (not stripped)', () => {
    const r = parse({ maxConcurrentRuns: 6 });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.body.maxConcurrentRuns).toBe(6);
  });

  it('accepts null to clear the cap (unlimited)', () => {
    const r = parse({ maxConcurrentRuns: null });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.body.maxConcurrentRuns).toBeNull();
  });

  it('rejects non-positive and non-integer caps', () => {
    expect(parse({ maxConcurrentRuns: 0 }).success).toBe(false);
    expect(parse({ maxConcurrentRuns: -2 }).success).toBe(false);
    expect(parse({ maxConcurrentRuns: 2.5 }).success).toBe(false);
  });

  it('still rejects an empty body', () => {
    expect(parse({}).success).toBe(false);
  });

  it('name-only and settings-only bodies still pass (unchanged behavior)', () => {
    expect(parse({ name: 'Exargen' }).success).toBe(true);
    expect(parse({ settings: { a: 1 } }).success).toBe(true);
  });
});

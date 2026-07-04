import { describe, it, expect } from 'vitest';
import { DbEntitlements } from './dbEntitlements';
import type { Entitlements } from './entitlements';

/** Env fallback stub: everything enabled except the keys listed. */
function envDisabling(...disabled: string[]): Entitlements {
  const set = new Set(disabled);
  return { isEnabled: (k) => !set.has(k) };
}

function storeWith(rows: { moduleKey: string; enabled: boolean }[]) {
  return {
    organizationEntitlement: {
      findMany: async () => rows,
    },
  };
}

describe('DbEntitlements — resolution order (PR1)', () => {
  it('answers from the env fallback before hydration', () => {
    const ent = new DbEntitlements(envDisabling('comments'));
    expect(ent.isEnabled('comments')).toBe(false);
    expect(ent.isEnabled('agent-runtime')).toBe(true);
    expect(ent.organizationId).toBeNull();
  });

  it('a DB row overrides the env default in BOTH directions after hydrate', async () => {
    const ent = new DbEntitlements(envDisabling('comments'));
    await ent.hydrate(
      storeWith([
        { moduleKey: 'comments', enabled: true },       // env says off → DB turns it on
        { moduleKey: 'agent-runtime', enabled: false }, // env says on  → DB turns it off
      ]),
      'org-1',
    );
    expect(ent.isEnabled('comments')).toBe(true);
    expect(ent.isEnabled('agent-runtime')).toBe(false);
    expect(ent.organizationId).toBe('org-1');
  });

  it('keys without a row keep falling back to env after hydrate', async () => {
    const ent = new DbEntitlements(envDisabling('notifications'));
    await ent.hydrate(storeWith([{ moduleKey: 'comments', enabled: false }]), 'org-1');
    expect(ent.isEnabled('notifications')).toBe(false); // env default still applies
    expect(ent.isEnabled('something-new')).toBe(true);  // unknown key → env default (on)
  });

  it('re-hydration replaces the row set (no stale leftovers)', async () => {
    const ent = new DbEntitlements(envDisabling());
    await ent.hydrate(storeWith([{ moduleKey: 'comments', enabled: false }]), 'org-1');
    expect(ent.isEnabled('comments')).toBe(false);
    await ent.hydrate(storeWith([]), 'org-1');
    expect(ent.isEnabled('comments')).toBe(true); // row gone → back to env default
  });
});

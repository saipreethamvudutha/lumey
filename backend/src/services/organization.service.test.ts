import './../test/prismaMock';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import {
  getDefaultOrganizationId,
  clearDefaultOrgCache,
  resolveUserOrganizationId,
  getOrganization,
  updateOrganization,
  listEntitlements,
  setEntitlement,
} from './organization.service';

beforeEach(() => {
  vi.clearAllMocks();
  clearDefaultOrgCache();
});

describe('getDefaultOrganizationId', () => {
  it('upserts the default org by slug and caches the id for the process', async () => {
    prismaMock.organization.upsert.mockResolvedValue({ id: 'org-default' } as never);

    expect(await getDefaultOrganizationId()).toBe('org-default');
    expect(await getDefaultOrganizationId()).toBe('org-default');

    // Cached: the second call must not hit the DB again.
    expect(prismaMock.organization.upsert).toHaveBeenCalledTimes(1);
    expect(prismaMock.organization.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { slug: 'exargen' } }),
    );
  });
});

describe('resolveUserOrganizationId', () => {
  it("returns the user's org and throws NotFound for a ghost user", async () => {
    prismaMock.user.findUnique.mockResolvedValueOnce({ organizationId: 'org-9' } as never);
    expect(await resolveUserOrganizationId('u1')).toBe('org-9');

    prismaMock.user.findUnique.mockResolvedValueOnce(null as never);
    await expect(resolveUserOrganizationId('ghost')).rejects.toThrow(/User not found/);
  });
});

describe('getOrganization', () => {
  it('returns the org with usage counts', async () => {
    prismaMock.organization.findUnique.mockResolvedValue({
      id: 'org-1', name: 'Exargen', slug: 'exargen', status: 'ACTIVE', settings: {}, createdAt: new Date(),
    } as never);
    vi.mocked(prismaMock.user.count)
      .mockResolvedValueOnce(10 as never)  // active users
      .mockResolvedValueOnce(2 as never);  // agents
    prismaMock.project.count.mockResolvedValue(8 as never);

    const org = await getOrganization('org-1');
    expect(org).toMatchObject({ name: 'Exargen', slug: 'exargen', counts: { users: 10, projects: 8, agents: 2 } });
  });

  it('404s a nonexistent org', async () => {
    prismaMock.organization.findUnique.mockResolvedValue(null as never);
    await expect(getOrganization('nope')).rejects.toThrow(/Organization not found/);
  });
});

describe('updateOrganization', () => {
  it('trims the name and rejects a blank one', async () => {
    prismaMock.organization.update.mockResolvedValue({ id: 'org-1', name: 'Exargen Labs' } as never);
    await updateOrganization('org-1', { name: '  Exargen Labs  ' });
    expect(prismaMock.organization.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ name: 'Exargen Labs' }) }),
    );
    await expect(updateOrganization('org-1', { name: '   ' })).rejects.toThrow(/cannot be empty/);
  });
});

describe('listEntitlements', () => {
  it('resolves DB rows first and env defaults for the rest, sorted, with source labels', async () => {
    prismaMock.organizationEntitlement.findMany.mockResolvedValue([
      { moduleKey: 'comments', enabled: false },
    ] as never);

    const rows = await listEntitlements('org-1', ['agent-runtime', 'comments'], (key) => key !== 'agent-runtime');

    expect(rows).toEqual([
      { moduleKey: 'agent-runtime', enabled: false, source: 'env' }, // env says disabled
      { moduleKey: 'comments', enabled: false, source: 'db' },      // DB row wins
    ]);
  });

  it('includes orphan DB rows for keys no longer registered (visible, not silently dropped)', async () => {
    prismaMock.organizationEntitlement.findMany.mockResolvedValue([
      { moduleKey: 'retired-module', enabled: true },
    ] as never);
    const rows = await listEntitlements('org-1', ['comments'], () => true);
    expect(rows.map((r) => r.moduleKey)).toEqual(['comments', 'retired-module']);
  });
});

describe('setEntitlement', () => {
  it('upserts by (org, moduleKey) and rejects a blank key', async () => {
    prismaMock.organizationEntitlement.upsert.mockResolvedValue({ moduleKey: 'comments', enabled: false } as never);
    await setEntitlement('org-1', ' comments ', false);
    expect(prismaMock.organizationEntitlement.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId_moduleKey: { organizationId: 'org-1', moduleKey: 'comments' } },
      }),
    );
    await expect(setEntitlement('org-1', '   ', true)).rejects.toThrow(/moduleKey is required/);
  });
});

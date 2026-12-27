import './../test/prismaMock';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prismaMock } from '../test/prismaMock';

const { logActivitySpy } = vi.hoisted(() => ({ logActivitySpy: vi.fn() }));
vi.mock('./activity.service', () => ({ __esModule: true, logActivity: logActivitySpy }));
vi.mock('../utils/password', () => ({ __esModule: true, hashPassword: vi.fn(async () => '$2b$12$unusable') }));
vi.mock('./organization.service', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getDefaultOrganizationId: vi.fn(async () => 'org-default'),
}));

import { scimCreateUser, scimListUsers, scimReplaceUser, scimPatchUser } from './scim.service';

const ROW = {
  id: 'u1',
  email: 'dir@example.com',
  name: 'Directory User',
  isActive: true,
  createdAt: new Date('2026-07-01T00:00:00Z'),
  updatedAt: new Date('2026-07-02T00:00:00Z'),
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('scimCreateUser', () => {
  it('provisions into the default org with an unusable password and SCIM envelope', async () => {
    prismaMock.user.findUnique.mockResolvedValue(null as never);
    prismaMock.user.create.mockResolvedValue(ROW as never);

    const scim = await scimCreateUser({ userName: 'Dir@Example.COM', displayName: 'Directory User' });

    expect(prismaMock.user.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          email: 'dir@example.com',
          organizationId: 'org-default',
          passwordHash: '$2b$12$unusable',
        }),
      }),
    );
    expect(scim.schemas).toEqual(['urn:ietf:params:scim:schemas:core:2.0:User']);
    expect(scim.userName).toBe('dir@example.com');
    expect(scim.active).toBe(true);
    expect(logActivitySpy).toHaveBeenCalledWith(expect.objectContaining({ action: 'scim_user_provisioned' }));
  });

  it('409s a duplicate userName and rejects a non-email userName', async () => {
    prismaMock.user.findUnique.mockResolvedValue(ROW as never);
    await expect(scimCreateUser({ userName: 'dir@example.com' })).rejects.toThrow(/already exists/);
    await expect(scimCreateUser({ userName: 'not-an-email' })).rejects.toThrow(/must be an email/);
  });
});

describe('scimListUsers', () => {
  it('supports the one filter IdPs send: userName eq', async () => {
    prismaMock.user.findMany.mockResolvedValue([ROW] as never);
    const out = await scimListUsers('userName eq "Dir@Example.COM"');
    expect(prismaMock.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { email: 'dir@example.com' } }),
    );
    expect(out.totalResults).toBe(1);
  });

  it('rejects unsupported filters loudly instead of returning everything', async () => {
    await expect(scimListUsers('emails co "x"')).rejects.toThrow(/Unsupported filter/);
  });
});

describe('deactivation — the security property', () => {
  it('PUT active:false bumps tokenVersion (kills live sessions) and audits', async () => {
    prismaMock.user.findUnique.mockResolvedValue(ROW as never);
    prismaMock.user.update.mockResolvedValue({ ...ROW, isActive: false } as never);

    const scim = await scimReplaceUser('u1', { active: false });

    expect(prismaMock.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ isActive: false, tokenVersion: { increment: 1 } }),
      }),
    );
    expect(scim.active).toBe(false);
    expect(logActivitySpy).toHaveBeenCalledWith(expect.objectContaining({ action: 'scim_user_deactivated' }));
  });

  it('PATCH replace handles both path-style and Okta pathless-value ops', async () => {
    prismaMock.user.findUnique.mockResolvedValue(ROW as never);
    prismaMock.user.update.mockResolvedValue({ ...ROW, isActive: false } as never);

    await scimPatchUser('u1', [{ op: 'Replace', value: { active: false } }]);
    expect(prismaMock.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ isActive: false, tokenVersion: { increment: 1 } }),
      }),
    );

    await expect(scimPatchUser('u1', [{ op: 'add', path: 'title', value: 'x' }])).rejects.toThrow(/Unsupported patch/);
  });

  it('re-activation does NOT bump tokenVersion (no session churn on restore)', async () => {
    prismaMock.user.findUnique.mockResolvedValue({ ...ROW, isActive: false } as never);
    prismaMock.user.update.mockResolvedValue(ROW as never);

    await scimPatchUser('u1', [{ op: 'replace', path: 'active', value: true }]);

    const data = (prismaMock.user.update.mock.calls[0][0] as { data: Record<string, unknown> }).data;
    expect(data.isActive).toBe(true);
    expect(data.tokenVersion).toBeUndefined();
    expect(logActivitySpy).toHaveBeenCalledWith(expect.objectContaining({ action: 'scim_user_reactivated' }));
  });
});

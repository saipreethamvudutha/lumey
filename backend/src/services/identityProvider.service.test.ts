import './../test/prismaMock';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import {
  createIdentityProvider,
  updateIdentityProvider,
  deleteIdentityProvider,
} from './identityProvider.service';

beforeEach(() => vi.clearAllMocks());

describe('createIdentityProvider', () => {
  it('normalizes domains (lowercase, dedup) and requires the OIDC shape', async () => {
    prismaMock.identityProvider.create.mockResolvedValue({ id: 'idp-1' } as never);

    await createIdentityProvider('org-1', {
      name: 'Keycloak',
      issuer: 'https://idp.example',
      clientId: 'lumey',
      domains: ['Example.COM', 'example.com', ' partner.dev '],
    });

    expect(prismaMock.identityProvider.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: 'org-1',
          domains: ['example.com', 'partner.dev'],
        }),
      }),
    );

    await expect(
      createIdentityProvider('org-1', { name: 'Broken', clientId: 'x' }), // no issuer/discovery
    ).rejects.toThrow(/issuer or discoveryUrl/);
    await expect(
      createIdentityProvider('org-1', { name: 'Broken', issuer: 'https://x' }), // no clientId
    ).rejects.toThrow(/clientId is required/);
  });

  it('rejects email-ish or URL-ish domain entries', async () => {
    await expect(
      createIdentityProvider('org-1', {
        name: 'K', issuer: 'https://x', clientId: 'c', domains: ['user@example.com'],
      }),
    ).rejects.toThrow(/bare hostnames/);
  });
});

describe('org scoping — the tenancy property', () => {
  it("update answers 404 for another org's provider id", async () => {
    prismaMock.identityProvider.findFirst.mockResolvedValue(null as never);
    await expect(updateIdentityProvider('org-1', 'idp-of-org-2', { name: 'X' })).rejects.toThrow(/not found/);
    expect(prismaMock.identityProvider.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'idp-of-org-2', organizationId: 'org-1' } }),
    );
    expect(prismaMock.identityProvider.update).not.toHaveBeenCalled();
  });

  it("delete answers 404 for another org's provider id", async () => {
    prismaMock.identityProvider.findFirst.mockResolvedValue(null as never);
    await expect(deleteIdentityProvider('org-1', 'idp-of-org-2')).rejects.toThrow(/not found/);
    expect(prismaMock.identityProvider.delete).not.toHaveBeenCalled();
  });
});

describe('updateIdentityProvider', () => {
  it('refuses an update that would strip the OIDC shape (merged validation)', async () => {
    prismaMock.identityProvider.findFirst.mockResolvedValue({
      id: 'idp-1', type: 'OIDC', issuer: 'https://idp.example', discoveryUrl: null, clientId: 'lumey',
    } as never);
    await expect(updateIdentityProvider('org-1', 'idp-1', { issuer: null })).rejects.toThrow(/issuer or discoveryUrl/);
  });

  it('applies a partial update while keeping the existing shape valid', async () => {
    prismaMock.identityProvider.findFirst.mockResolvedValue({
      id: 'idp-1', type: 'OIDC', issuer: 'https://idp.example', discoveryUrl: null, clientId: 'lumey',
    } as never);
    prismaMock.identityProvider.update.mockResolvedValue({ id: 'idp-1' } as never);

    await updateIdentityProvider('org-1', 'idp-1', { isEnabled: false, domains: ['EXAMPLE.COM'] });

    expect(prismaMock.identityProvider.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ isEnabled: false, domains: ['example.com'] }),
      }),
    );
  });
});

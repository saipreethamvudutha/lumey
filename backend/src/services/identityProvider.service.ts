/**
 * Identity-provider admin CRUD (PR2) — always scoped to the caller's org.
 * The client secret is never stored or returned: `clientSecretRef` names an
 * env var on the backend host; the admin UI shows only the name.
 */
import prisma from '../config/database';
import { NotFoundError, ValidationError } from '../utils/errors';
import type { IdentityProviderType } from '@prisma/client';

export interface IdpInput {
  type?: IdentityProviderType;
  name?: string;
  issuer?: string | null;
  discoveryUrl?: string | null;
  clientId?: string | null;
  clientSecretRef?: string | null;
  domains?: string[];
  jitProvisioning?: boolean;
  roleMapping?: Record<string, unknown>;
  isEnabled?: boolean;
}

const SELECT = {
  id: true,
  type: true,
  name: true,
  issuer: true,
  discoveryUrl: true,
  clientId: true,
  clientSecretRef: true, // an env-var NAME, not a secret
  domains: true,
  jitProvisioning: true,
  roleMapping: true,
  isEnabled: true,
  createdAt: true,
  updatedAt: true,
} as const;

function normalizeDomains(domains: string[] | undefined): string[] | undefined {
  if (domains === undefined) return undefined;
  const cleaned = [...new Set(domains.map((d) => d.trim().toLowerCase()).filter(Boolean))];
  if (cleaned.some((d) => d.includes('@') || d.includes('/'))) {
    throw new ValidationError('Domains must be bare hostnames (e.g. example.com)');
  }
  return cleaned;
}

/** An OIDC provider is startable only with an issuer source + clientId. */
function assertOidcShape(input: { issuer?: string | null; discoveryUrl?: string | null; clientId?: string | null }) {
  if (!input.issuer && !input.discoveryUrl) {
    throw new ValidationError('Provide issuer or discoveryUrl');
  }
  if (!input.clientId) throw new ValidationError('clientId is required');
}

export async function listIdentityProviders(organizationId: string) {
  return prisma.identityProvider.findMany({
    where: { organizationId },
    select: SELECT,
    orderBy: { createdAt: 'asc' },
  });
}

export async function createIdentityProvider(organizationId: string, input: IdpInput) {
  const name = input.name?.trim();
  if (!name) throw new ValidationError('Name is required');
  const type = input.type ?? 'OIDC';
  if (type === 'OIDC') assertOidcShape(input);

  return prisma.identityProvider.create({
    data: {
      organizationId,
      type,
      name,
      issuer: input.issuer ?? null,
      discoveryUrl: input.discoveryUrl ?? null,
      clientId: input.clientId ?? null,
      clientSecretRef: input.clientSecretRef ?? null,
      domains: normalizeDomains(input.domains) ?? [],
      jitProvisioning: input.jitProvisioning ?? true,
      roleMapping: (input.roleMapping ?? {}) as never,
      isEnabled: input.isEnabled ?? true,
    },
    select: SELECT,
  });
}

/** Update, org-scoped: an id from ANOTHER org answers the same 404 as a missing one. */
export async function updateIdentityProvider(organizationId: string, id: string, input: IdpInput) {
  const existing = await prisma.identityProvider.findFirst({ where: { id, organizationId } });
  if (!existing) throw new NotFoundError('Identity provider not found');

  const merged = {
    issuer: input.issuer !== undefined ? input.issuer : existing.issuer,
    discoveryUrl: input.discoveryUrl !== undefined ? input.discoveryUrl : existing.discoveryUrl,
    clientId: input.clientId !== undefined ? input.clientId : existing.clientId,
  };
  if ((input.type ?? existing.type) === 'OIDC') assertOidcShape(merged);

  return prisma.identityProvider.update({
    where: { id },
    data: {
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.issuer !== undefined ? { issuer: input.issuer } : {}),
      ...(input.discoveryUrl !== undefined ? { discoveryUrl: input.discoveryUrl } : {}),
      ...(input.clientId !== undefined ? { clientId: input.clientId } : {}),
      ...(input.clientSecretRef !== undefined ? { clientSecretRef: input.clientSecretRef } : {}),
      ...(input.domains !== undefined ? { domains: normalizeDomains(input.domains) } : {}),
      ...(input.jitProvisioning !== undefined ? { jitProvisioning: input.jitProvisioning } : {}),
      ...(input.roleMapping !== undefined ? { roleMapping: input.roleMapping as never } : {}),
      ...(input.isEnabled !== undefined ? { isEnabled: input.isEnabled } : {}),
    },
    select: SELECT,
  });
}

/** Delete, org-scoped. Cascades AuthIdentity links (schema onDelete). */
export async function deleteIdentityProvider(organizationId: string, id: string) {
  const existing = await prisma.identityProvider.findFirst({ where: { id, organizationId }, select: { id: true } });
  if (!existing) throw new NotFoundError('Identity provider not found');
  await prisma.identityProvider.delete({ where: { id } });
}

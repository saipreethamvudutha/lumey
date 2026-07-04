/**
 * SCIM 2.0 skeleton (PR2) — the inbound directory-provisioning surface for
 * enterprise IdPs (Okta/Entra "provisioning" tabs). Deliberately a SUBSET:
 * create, read (by id / userName filter), replace, patch-active — the
 * operations directory sync actually uses — shaped per RFC 7643/7644 so a
 * real IdP recognizes the envelope.
 *
 * Deactivation model: SCIM `active:false` maps to `isActive:false` AND a
 * tokenVersion bump, so deprovisioning a user kills their live sessions
 * immediately — the property a security review looks for.
 *
 * Tenancy: today the token is deployment-wide (env), so rows land in the
 * DEFAULT org; per-org SCIM tokens arrive with multi-org onboarding
 * (documented defer, docs/modules/SSO.md).
 */
import { randomBytes } from 'crypto';
import prisma from '../config/database';
import { UserRole, type User } from '@prisma/client';
import { hashPassword } from '../utils/password';
import { normalizeEmail } from '../utils/email';
import { ValidationError, NotFoundError, ConflictError } from '../utils/errors';
import { getDefaultOrganizationId } from './organization.service';
import { logActivity } from './activity.service';
import { securityLogger } from '../lib/logger';

const SCIM_USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User';

export interface ScimUser {
  schemas: [typeof SCIM_USER_SCHEMA];
  id: string;
  userName: string;
  displayName: string;
  active: boolean;
  emails: { value: string; primary: boolean }[];
  meta: { resourceType: 'User'; created: string; lastModified: string };
}

function toScim(user: Pick<User, 'id' | 'email' | 'name' | 'isActive' | 'createdAt' | 'updatedAt'>): ScimUser {
  return {
    schemas: [SCIM_USER_SCHEMA],
    id: user.id,
    userName: user.email,
    displayName: user.name,
    active: user.isActive,
    emails: [{ value: user.email, primary: true }],
    meta: { resourceType: 'User', created: user.createdAt.toISOString(), lastModified: user.updatedAt.toISOString() },
  };
}

interface ScimUserInput {
  userName?: string;
  displayName?: string;
  name?: { formatted?: string; givenName?: string; familyName?: string };
  active?: boolean;
  emails?: { value?: string; primary?: boolean }[];
}

function resolveEmail(input: ScimUserInput): string {
  const raw = input.userName ?? input.emails?.find((e) => e.primary)?.value ?? input.emails?.[0]?.value;
  if (!raw || !raw.includes('@')) throw new ValidationError('userName must be an email address');
  return normalizeEmail(raw);
}

function resolveName(input: ScimUserInput, fallback: string): string {
  return (
    input.displayName?.trim() ||
    input.name?.formatted?.trim() ||
    [input.name?.givenName, input.name?.familyName].filter(Boolean).join(' ').trim() ||
    fallback
  );
}

/** POST /scim/v2/Users */
export async function scimCreateUser(input: ScimUserInput): Promise<ScimUser> {
  const email = resolveEmail(input);
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) throw new ConflictError('User already exists');

  const organizationId = await getDefaultOrganizationId();
  // Directory-provisioned users authenticate via SSO — password unusable.
  const passwordHash = await hashPassword(randomBytes(32).toString('hex'));
  const user = await prisma.user.create({
    data: {
      email,
      name: resolveName(input, email.split('@')[0]),
      passwordHash,
      role: UserRole.ENGINEER,
      isActive: input.active ?? true,
      organizationId,
    },
  });
  await logActivity({
    userId: user.id,
    action: 'scim_user_provisioned',
    targetType: 'user',
    targetId: user.id,
    details: { email },
  });
  securityLogger.info({ event: 'scim_user_created', userId: user.id, email }, 'scim user created');
  return toScim(user);
}

/** GET /scim/v2/Users/:id */
export async function scimGetUser(id: string): Promise<ScimUser> {
  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) throw new NotFoundError('User not found');
  return toScim(user);
}

/** GET /scim/v2/Users?filter=userName eq "x" — the one filter IdPs send. */
export async function scimListUsers(filter?: string): Promise<{ totalResults: number; Resources: ScimUser[] }> {
  let where = {};
  if (filter) {
    const m = /^userName\s+eq\s+"([^"]+)"$/i.exec(filter.trim());
    if (!m) throw new ValidationError('Unsupported filter — only: userName eq "value"');
    where = { email: normalizeEmail(m[1]) };
  }
  const users = await prisma.user.findMany({ where, orderBy: { createdAt: 'asc' }, take: 100 });
  return { totalResults: users.length, Resources: users.map(toScim) };
}

/** PUT /scim/v2/Users/:id — full replace (subset: name + active). */
export async function scimReplaceUser(id: string, input: ScimUserInput): Promise<ScimUser> {
  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) throw new NotFoundError('User not found');
  const active = input.active ?? user.isActive;
  const updated = await prisma.user.update({
    where: { id },
    data: {
      name: resolveName(input, user.name),
      isActive: active,
      // Deprovisioning must kill live sessions, not just block new logins.
      ...(user.isActive && !active ? { tokenVersion: { increment: 1 } } : {}),
    },
  });
  if (user.isActive !== active) {
    await logActivity({
      userId: id,
      action: active ? 'scim_user_reactivated' : 'scim_user_deactivated',
      targetType: 'user',
      targetId: id,
    });
    securityLogger.info({ event: 'scim_user_active_change', userId: id, active }, 'scim active change');
  }
  return toScim(updated);
}

interface ScimPatchOp {
  op: string;
  path?: string;
  value?: unknown;
}

/** PATCH /scim/v2/Users/:id — RFC 7644 Operations; `replace active` + `replace displayName`. */
export async function scimPatchUser(id: string, operations: ScimPatchOp[]): Promise<ScimUser> {
  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) throw new NotFoundError('User not found');

  let active: boolean | undefined;
  let name: string | undefined;
  for (const op of operations ?? []) {
    if (op.op?.toLowerCase() !== 'replace') continue;
    if (op.path === 'active' && typeof op.value === 'boolean') active = op.value;
    if (op.path === 'displayName' && typeof op.value === 'string') name = op.value.trim();
    // Okta-style pathless replace: { op:'replace', value:{ active:false } }
    if (!op.path && op.value && typeof op.value === 'object') {
      const v = op.value as { active?: boolean; displayName?: string };
      if (typeof v.active === 'boolean') active = v.active;
      if (typeof v.displayName === 'string') name = v.displayName.trim();
    }
  }
  if (active === undefined && name === undefined) {
    throw new ValidationError('Unsupported patch — only replace of active/displayName');
  }

  const updated = await prisma.user.update({
    where: { id },
    data: {
      ...(name ? { name } : {}),
      ...(active !== undefined ? { isActive: active } : {}),
      ...(active === false && user.isActive ? { tokenVersion: { increment: 1 } } : {}),
    },
  });
  if (active !== undefined && active !== user.isActive) {
    await logActivity({
      userId: id,
      action: active ? 'scim_user_reactivated' : 'scim_user_deactivated',
      targetType: 'user',
      targetId: id,
    });
    securityLogger.info({ event: 'scim_user_active_change', userId: id, active }, 'scim active change');
  }
  return toScim(updated);
}

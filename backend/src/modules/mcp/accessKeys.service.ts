/** Keys that let an outside AI client act for one person, within that person's rights and the key's scopes. */
import { createHash, randomBytes } from 'node:crypto';
import type { User } from '@prisma/client';
import prisma from '../../config/database';
import { NotFoundError } from '../../utils/errors';

export const SCOPES = ['read', 'write'] as const;
export type Scope = (typeof SCOPES)[number];

const hash = (token: string): string => createHash('sha256').update(token).digest('hex');
const SHOWN = { id: true, name: true, prefix: true, scopes: true, expiresAt: true, lastUsedAt: true, createdAt: true } as const;

export async function createKey(user: Pick<User, 'id' | 'organizationId'>, input: { name: string; scopes: Scope[]; days: number }) {
  const token = `lmy_${randomBytes(32).toString('base64url')}`;
  const key = await prisma.apiAccessToken.create({
    data: { organizationId: user.organizationId, userId: user.id, name: input.name, tokenHash: hash(token), prefix: token.slice(0, 10), scopes: input.scopes, expiresAt: new Date(Date.now() + input.days * 86_400_000) },
    select: SHOWN,
  });
  return { ...key, token }; // the only time the token is ever shown
}

export async function listKeys(userId: string) {
  return prisma.apiAccessToken.findMany({ where: { userId, revokedAt: null }, select: SHOWN, orderBy: { createdAt: 'desc' } });
}

export async function revokeKey(userId: string, id: string): Promise<void> {
  const { count } = await prisma.apiAccessToken.updateMany({ where: { id, userId, revokedAt: null }, data: { revokedAt: new Date() } });
  if (!count) throw new NotFoundError('Access key');
}

/** Who a key belongs to and what it may do, or null for anything not valid right now. */
export async function resolveKey(token: string): Promise<{ user: User; scopes: Scope[]; id: string } | null> {
  if (!token.startsWith('lmy_') || token.length > 100) return null;
  const key = await prisma.apiAccessToken.findUnique({ where: { tokenHash: hash(token) }, include: { user: true } });
  if (!key || key.revokedAt || (key.expiresAt && key.expiresAt < new Date())) return null;
  if (!key.user.isActive || key.user.userType !== 'HUMAN' || key.user.role === 'CLIENT') return null;
  if (!key.lastUsedAt || Date.now() - key.lastUsedAt.getTime() > 60_000) await prisma.apiAccessToken.update({ where: { id: key.id }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
  return { user: key.user, scopes: key.scopes as Scope[], id: key.id };
}

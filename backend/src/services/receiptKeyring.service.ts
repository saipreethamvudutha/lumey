/**
 * Receipt signing keyring — rotatable keys for run-receipt digests (PR4).
 *
 * The trust model: the database stores key *metadata only* (`ReceiptSigningKey`
 * rows carry a kid, status, and timestamps — never key material). The actual
 * HMAC secret for a kid is DERIVED on demand with HKDF-SHA256 over the server
 * master secret + the kid. So:
 *
 *  * a database dump cannot re-sign a tampered receipt — the master secret
 *    lives only in the environment;
 *  * rotation is cheap: retire the active row, insert a new kid. No re-signing
 *    of history — every receipt verifies with the key its own `kid` names;
 *  * losing the DB rows loses nothing cryptographic — kids are re-derivable
 *    as long as the master secret survives.
 *
 * Master secret: `LUMEY_RECEIPT_SECRET` when set, else `JWT_ACCESS_SECRET`
 * (always present, ≥32 chars). That means kid-signed receipts are *always*
 * HMAC'd — the plain-SHA-256 fallback only ever applied to legacy (null-kid)
 * receipts issued before the keyring existed.
 */
import crypto from 'crypto';
import prisma from '../config/database';
import { env } from '../config/env';
import { NotFoundError } from '../utils/errors';
import type { ReceiptSigningKey } from '@prisma/client';

/** Algorithm tag stamped on keyring rows and kid-signed receipts. */
export const KEYRING_ALGO = 'hmac-sha256-hkdf';

const HKDF_SALT = 'lumey-receipt-keyring-v1';
const DERIVED_KEY_BYTES = 32;

function masterSecret(): string {
  return process.env.LUMEY_RECEIPT_SECRET || env.JWT_ACCESS_SECRET;
}

/**
 * Derive the HMAC key for a kid. Pure function of (master secret, kid) — the
 * same kid always yields the same key, which is what lets historical receipts
 * verify forever without storing secrets.
 */
export function deriveReceiptKey(kid: string): Buffer {
  return Buffer.from(
    crypto.hkdfSync('sha256', masterSecret(), HKDF_SALT, `lumey-receipt-key:${kid}`, DERIVED_KEY_BYTES),
  );
}

/** Mint a fresh kid — short, unique, safe to display in UIs and exports. */
function mintKid(): string {
  return `rk-${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * The key THIS ORG's new receipts sign with. Auto-creates the org's first key
 * on demand so callers never deal with an empty keyring. Scoping is per-org
 * (a tenant's rotation never touches a neighbour); derivation stays
 * HKDF(master, kid) — kids are globally unique, so org separation is already
 * cryptographic.
 */
export async function getActiveSigningKey(organizationId: string): Promise<ReceiptSigningKey> {
  const active = await prisma.receiptSigningKey.findFirst({
    where: { status: 'ACTIVE', organizationId },
    orderBy: { createdAt: 'desc' },
  });
  if (active) return active;
  return prisma.receiptSigningKey.create({
    data: { organizationId, kid: mintKid(), status: 'ACTIVE', algorithm: KEYRING_ALGO, activatedAt: new Date() },
  });
}

/**
 * Rotate: retire whatever is active, mint a new active key. Historical
 * receipts are untouched — they keep verifying through their own kid.
 */
export async function rotateSigningKey(organizationId: string): Promise<{ retired: ReceiptSigningKey[]; active: ReceiptSigningKey }> {
  return prisma.$transaction(async (tx) => {
    const current = await tx.receiptSigningKey.findMany({ where: { status: 'ACTIVE', organizationId } });
    if (current.length > 0) {
      await tx.receiptSigningKey.updateMany({
        where: { id: { in: current.map((k) => k.id) } },
        data: { status: 'RETIRED', retiredAt: new Date() },
      });
    }
    const active = await tx.receiptSigningKey.create({
      data: { organizationId, kid: mintKid(), status: 'ACTIVE', algorithm: KEYRING_ALGO, activatedAt: new Date() },
    });
    return {
      retired: current.map((k) => ({ ...k, status: 'RETIRED' as const })),
      active,
    };
  });
}

/**
 * Resolve a kid for verification. Retired keys resolve fine (that's the whole
 * point); an *unknown* kid is a tamper signal — the receipt names a key this
 * server never minted.
 */
export async function keyForKid(kid: string): Promise<ReceiptSigningKey> {
  const key = await prisma.receiptSigningKey.findUnique({ where: { kid } });
  if (!key) throw new NotFoundError(`Unknown receipt signing key: ${kid}`);
  return key;
}

/** The org's keys, newest first — the admin rotation UI's list. */
export async function listSigningKeys(organizationId: string): Promise<ReceiptSigningKey[]> {
  return prisma.receiptSigningKey.findMany({ where: { organizationId }, orderBy: { createdAt: 'desc' } });
}

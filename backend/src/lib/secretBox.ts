/**
 * secretBox — authenticated encryption for credentials at rest (AES-256-GCM).
 *
 * Used for per-org model-provider API keys: sealed on write, opened only at
 * the moment a client is built, never returned by any API. The data key is
 * derived (HKDF-SHA256, purpose-labelled) from a server-side master secret:
 * `LUMEY_CREDENTIALS_SECRET` when set, else `JWT_ACCESS_SECRET` — the same
 * fallback discipline as the receipt keyring, and the label keeps the derived
 * keys disjoint across purposes even on a shared master.
 *
 * Wire format: `v1:<iv b64>:<tag b64>:<ciphertext b64>` — versioned so the
 * algorithm can rotate without re-sealing breaking old rows.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'crypto';
import { env } from '../config/env';

const VERSION = 'v1';
const ALG = 'aes-256-gcm';
const HKDF_INFO = 'lumey-credentials-v1';

function masterSecret(): string {
  return process.env.LUMEY_CREDENTIALS_SECRET || env.JWT_ACCESS_SECRET;
}

function dataKey(): Buffer {
  return Buffer.from(hkdfSync('sha256', masterSecret(), Buffer.alloc(0), HKDF_INFO, 32));
}

/** Seal a plaintext secret for storage. */
export function sealSecret(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALG, dataKey(), iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join(':');
}

/** Open a sealed secret. Throws on tampering or a wrong/rotated master. */
export function openSecret(sealed: string): string {
  const [version, ivB64, tagB64, ctB64] = sealed.split(':');
  if (version !== VERSION || !ivB64 || !tagB64 || !ctB64) {
    throw new Error('secretBox: unrecognized sealed format');
  }
  const decipher = createDecipheriv(ALG, dataKey(), Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]).toString('utf8');
}

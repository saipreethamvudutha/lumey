import '../test/prismaMock';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import {
  issueRunReceipt,
  getRunReceipt,
  exportReceiptAttestation,
  listReceiptAttestations,
} from './runReceipt.service';
import { KEYRING_ALGO, rotateSigningKey } from './receiptKeyring.service';

const { getRunSdlcSpy } = vi.hoisted(() => ({ getRunSdlcSpy: vi.fn() }));
vi.mock('./runSdlc.service', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getRunSdlc: getRunSdlcSpy,
}));

const activeKey = {
  id: 'k1', kid: 'rk-active00001', status: 'ACTIVE', algorithm: KEYRING_ALGO,
  publicJwk: null, createdAt: new Date('2026-07-01T00:00:00Z'),
  activatedAt: new Date('2026-07-01T00:00:00Z'), retiredAt: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.agentRun.findUnique.mockResolvedValue({
    id: 'r1', taskId: 't1', agentId: 'a1', organizationId: 'org1', model: 'qwen2.5-coder:14b', status: 'AWAITING_REVIEW',
    summary: 'done', startedAt: new Date('2026-06-28T09:00:00Z'), endedAt: null,
    inputTokens: 1200, outputTokens: 800, totalTokens: 2000,
  } as never);
  prismaMock.runStep.findMany.mockResolvedValue([{ type: 'EDIT' }, { type: 'EDIT' }, { type: 'TEST' }] as never);
  getRunSdlcSpy.mockResolvedValue({
    commits: [{ sha: 'a' }, { sha: 'b' }],
    pullRequest: { externalId: 'o/r#42', number: 42, url: 'u', state: 'OPEN' },
    checks: [
      { status: 'COMPLETED', conclusion: 'SUCCESS' },
      { status: 'COMPLETED', conclusion: 'FAILURE' },
    ],
  } as never);
  prismaMock.runReceipt.upsert.mockResolvedValue({ id: 'rec1' } as never);
  // Keyring: an active key exists, and its kid resolves for verification.
  prismaMock.receiptSigningKey.findFirst.mockResolvedValue(activeKey as never);
  prismaMock.receiptSigningKey.findUnique.mockResolvedValue(activeKey as never);
});

describe('issueRunReceipt', () => {
  it('snapshots the run + work, signs with the active kid', async () => {
    await issueRunReceipt('r1');
    const arg = prismaMock.runReceipt.upsert.mock.calls[0][0] as {
      where: { runId: string };
      create: { digest: string; algo: string; kid: string; content: Record<string, unknown> };
    };
    expect(arg.where).toEqual({ runId: 'r1' });
    expect(arg.create.algo).toBe(KEYRING_ALGO); // kid-signed — never the plain-hash fallback
    expect(arg.create.kid).toBe('rk-active00001');
    expect(arg.create.digest).toMatch(/^[0-9a-f]{64}$/);
    const work = arg.create.content.work as Record<string, unknown>;
    expect(work).toMatchObject({ steps: 3, commits: 2 });
    expect(work.checks).toEqual({ total: 2, passed: 1, failed: 1 });
    expect((arg.create.content.usage as Record<string, unknown>).totalTokens).toBe(2000);
  });

  it('is a no-op (null) when the run is gone', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue(null as never);
    expect(await issueRunReceipt('gone')).toBeNull();
    expect(prismaMock.runReceipt.upsert).not.toHaveBeenCalled();
  });
});

describe('getRunReceipt', () => {
  /** Issue a receipt and return the exact row the service persisted. */
  async function issuedRow() {
    await issueRunReceipt('r1');
    const { content, digest, algo, kid } = (prismaMock.runReceipt.upsert.mock.calls[0][0] as {
      create: { content: unknown; digest: string; algo: string; kid: string };
    }).create;
    return { id: 'rec1', runId: 'r1', content, digest, algo, kid, issuedAt: new Date() };
  }

  it('verifies an untampered kid-signed receipt and flags a tampered one', async () => {
    const row = await issuedRow();

    prismaMock.runReceipt.findUnique.mockResolvedValue(row as never);
    expect((await getRunReceipt('r1'))?.verified).toBe(true);

    // Tamper with the stored snapshot — the recomputed digest no longer matches.
    const tampered = { ...(row.content as Record<string, unknown>), usage: { totalTokens: 999_999 } };
    prismaMock.runReceipt.findUnique.mockResolvedValue({ ...row, content: tampered } as never);
    expect((await getRunReceipt('r1'))?.verified).toBe(false);
  });

  it('keeps verifying after the signing key is RETIRED (rotation never orphans history)', async () => {
    const row = await issuedRow();
    prismaMock.runReceipt.findUnique.mockResolvedValue(row as never);
    // The key rotated: its row is now RETIRED, but the kid still derives the same HMAC key.
    prismaMock.receiptSigningKey.findUnique.mockResolvedValue({ ...activeKey, status: 'RETIRED', retiredAt: new Date() } as never);
    expect((await getRunReceipt('r1'))?.verified).toBe(true);
  });

  it('flags a receipt whose kid this server never minted (forged kid)', async () => {
    const row = await issuedRow();
    prismaMock.runReceipt.findUnique.mockResolvedValue({ ...row, kid: 'rk-forged00000' } as never);
    prismaMock.receiptSigningKey.findUnique.mockResolvedValue(null);
    expect((await getRunReceipt('r1'))?.verified).toBe(false);
  });

  it('verifies legacy (null-kid) receipts through the old static path', async () => {
    // A pre-keyring receipt: plain SHA-256 over the canonical content (no
    // LUMEY_RECEIPT_SECRET in tests), kid null.
    const crypto = await import('crypto');
    const content = { version: 1, legacy: true };
    const canonical = '{"legacy":true,"version":1}';
    const digest = crypto.createHash('sha256').update(canonical).digest('hex');
    prismaMock.runReceipt.findUnique.mockResolvedValue({ runId: 'r1', content, digest, algo: 'sha256', kid: null } as never);
    expect((await getRunReceipt('r1'))?.verified).toBe(true);

    prismaMock.runReceipt.findUnique.mockResolvedValue({ runId: 'r1', content: { ...content, legacy: false }, digest, algo: 'sha256', kid: null } as never);
    expect((await getRunReceipt('r1'))?.verified).toBe(false);
  });

  it('returns null when no receipt has been issued', async () => {
    prismaMock.runReceipt.findUnique.mockResolvedValue(null as never);
    expect(await getRunReceipt('r1')).toBeNull();
  });
});

describe('exportReceiptAttestation', () => {
  async function issuedRow() {
    await issueRunReceipt('r1');
    const { content, digest, algo, kid } = (prismaMock.runReceipt.upsert.mock.calls[0][0] as {
      create: { content: unknown; digest: string; algo: string; kid: string };
    }).create;
    return { id: 'rec1', runId: 'r1', content, digest, algo, kid, issuedAt: new Date('2026-07-04T12:00:00Z') };
  }

  it('INSERTs a ledger row and returns the portable document — receipt untouched', async () => {
    const row = await issuedRow();
    prismaMock.runReceipt.findUnique.mockResolvedValue(row as never);
    prismaMock.receiptAttestation.create.mockResolvedValue({
      id: 'att1', runReceiptId: 'rec1', digest: row.digest, kid: row.kid,
      target: 'auditor-acme', exportedAt: new Date('2026-07-04T13:00:00Z'),
    } as never);

    const doc = await exportReceiptAttestation('r1', 'auditor-acme');

    expect(prismaMock.receiptAttestation.create).toHaveBeenCalledWith({
      data: { runReceiptId: 'rec1', digest: row.digest, kid: row.kid, target: 'auditor-acme' },
    });
    // Append-only: the receipt row itself is never written.
    expect(prismaMock.runReceipt.update).not.toHaveBeenCalled();
    expect(prismaMock.runReceipt.upsert).toHaveBeenCalledTimes(1); // only the fixture issue
    expect(doc).toMatchObject({
      format: 'lumey-receipt-attestation/v1',
      attestationId: 'att1',
      verified: true,
      receipt: { runId: 'r1', digest: row.digest, kid: row.kid },
    });
  });

  it('refuses to attest a receipt that fails verification', async () => {
    const row = await issuedRow();
    const tampered = { ...(row.content as Record<string, unknown>), usage: { totalTokens: 1 } };
    prismaMock.runReceipt.findUnique.mockResolvedValue({ ...row, content: tampered } as never);
    await expect(exportReceiptAttestation('r1', 'auditor')).rejects.toThrow(/refusing to attest/);
    expect(prismaMock.receiptAttestation.create).not.toHaveBeenCalled();
  });

  it('returns null when the run has no receipt', async () => {
    prismaMock.runReceipt.findUnique.mockResolvedValue(null as never);
    expect(await exportReceiptAttestation('r1', 'auditor')).toBeNull();
  });
});

describe('listReceiptAttestations', () => {
  it('lists the ledger newest first, [] when no receipt', async () => {
    prismaMock.runReceipt.findUnique.mockResolvedValue({ id: 'rec1' } as never);
    prismaMock.receiptAttestation.findMany.mockResolvedValue([] as never);
    await listReceiptAttestations('r1');
    expect(prismaMock.receiptAttestation.findMany).toHaveBeenCalledWith({
      where: { runReceiptId: 'rec1' },
      orderBy: { exportedAt: 'desc' },
    });

    prismaMock.runReceipt.findUnique.mockResolvedValue(null as never);
    expect(await listReceiptAttestations('r1')).toEqual([]);
  });
});

describe('end-to-end rotation invariant', () => {
  it('a receipt issued before rotation still verifies after it', async () => {
    // Issue under the current active key…
    await issueRunReceipt('r1');
    const { content, digest, algo, kid } = (prismaMock.runReceipt.upsert.mock.calls[0][0] as {
      create: { content: unknown; digest: string; algo: string; kid: string };
    }).create;

    // …rotate (retire it, mint a new active kid)…
    prismaMock.$transaction.mockImplementation(async (fn: unknown) =>
      (fn as (tx: typeof prismaMock) => Promise<unknown>)(prismaMock),
    );
    prismaMock.receiptSigningKey.findMany.mockResolvedValue([activeKey] as never);
    prismaMock.receiptSigningKey.updateMany.mockResolvedValue({ count: 1 } as never);
    prismaMock.receiptSigningKey.create.mockImplementation(
      (({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: 'k2', ...data })) as never,
    );
    const { active: newActive } = await rotateSigningKey('org1');
    expect(newActive.kid).not.toBe(kid);

    // …and the old receipt still verifies via its own (now-retired) kid.
    prismaMock.runReceipt.findUnique.mockResolvedValue({ runId: 'r1', content, digest, algo, kid } as never);
    prismaMock.receiptSigningKey.findUnique.mockResolvedValue({ ...activeKey, status: 'RETIRED' } as never);
    expect((await getRunReceipt('r1'))?.verified).toBe(true);
  });
});

describe('downgrade armor (H2)', () => {
  it('a kid-stripped receipt issued after the keyring exists reads as tampered', async () => {
    // Attacker rewrote content + re-hashed under the unkeyed legacy path.
    const crypto = await import('crypto');
    const content = { version: 1, evil: true };
    const digest = crypto.createHash('sha256').update('{"evil":true,"version":1}').digest('hex');
    prismaMock.runReceipt.findUnique.mockResolvedValue({
      runId: 'r1', content, digest, algo: 'sha256', kid: null,
      issuedAt: new Date('2026-07-05T00:00:00Z'), // AFTER the keyring was born
    } as never);
    prismaMock.receiptSigningKey.findFirst.mockResolvedValue({ createdAt: new Date('2026-07-01T00:00:00Z') } as never);
    expect((await getRunReceipt('r1'))?.verified).toBe(false);
  });

  it('genuine pre-keyring receipts still verify', async () => {
    const crypto = await import('crypto');
    const content = { version: 1, legacy: true };
    const digest = crypto.createHash('sha256').update('{"legacy":true,"version":1}').digest('hex');
    prismaMock.runReceipt.findUnique.mockResolvedValue({
      runId: 'r1', content, digest, algo: 'sha256', kid: null,
      issuedAt: new Date('2026-06-01T00:00:00Z'), // BEFORE the keyring
    } as never);
    prismaMock.receiptSigningKey.findFirst.mockResolvedValue({ createdAt: new Date('2026-07-01T00:00:00Z') } as never);
    expect((await getRunReceipt('r1'))?.verified).toBe(true);
  });

  it('refuses to attest an unkeyed legacy receipt even when it verifies', async () => {
    const crypto = await import('crypto');
    const content = { version: 1, legacy: true };
    const digest = crypto.createHash('sha256').update('{"legacy":true,"version":1}').digest('hex');
    prismaMock.runReceipt.findUnique.mockResolvedValue({
      id: 'rec1', runId: 'r1', content, digest, algo: 'sha256', kid: null,
      issuedAt: new Date('2026-06-01T00:00:00Z'),
    } as never);
    prismaMock.receiptSigningKey.findFirst.mockResolvedValue({ createdAt: new Date('2026-07-01T00:00:00Z') } as never);
    await expect(exportReceiptAttestation('r1', 'auditor')).rejects.toThrow(/unkeyed/);
    expect(prismaMock.receiptAttestation.create).not.toHaveBeenCalled();
  });
});

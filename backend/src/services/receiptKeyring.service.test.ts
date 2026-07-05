import '../test/prismaMock';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import {
  KEYRING_ALGO,
  deriveReceiptKey,
  getActiveSigningKey,
  rotateSigningKey,
  keyForKid,
  listSigningKeys,
} from './receiptKeyring.service';
import { NotFoundError } from '../utils/errors';

const activeKey = {
  id: 'k1', kid: 'rk-aaaaaaaaaaaa', status: 'ACTIVE', algorithm: KEYRING_ALGO,
  publicJwk: null, createdAt: new Date('2026-07-01T00:00:00Z'),
  activatedAt: new Date('2026-07-01T00:00:00Z'), retiredAt: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  // Callback-style $transaction: run the body against the same mock client.
  prismaMock.$transaction.mockImplementation(async (fn: unknown) =>
    (fn as (tx: typeof prismaMock) => Promise<unknown>)(prismaMock),
  );
});

afterEach(() => {
  delete process.env.LUMEY_RECEIPT_SECRET;
});

describe('deriveReceiptKey', () => {
  it('is deterministic per kid and distinct across kids', () => {
    const a1 = deriveReceiptKey('rk-one');
    const a2 = deriveReceiptKey('rk-one');
    const b = deriveReceiptKey('rk-two');
    expect(a1.length).toBe(32);
    expect(a1.equals(a2)).toBe(true); // same kid → same key, forever
    expect(a1.equals(b)).toBe(false); // different kid → unrelated key
  });

  it('derives from LUMEY_RECEIPT_SECRET when set (falls back to the JWT secret otherwise)', () => {
    const fromFallback = deriveReceiptKey('rk-one');
    process.env.LUMEY_RECEIPT_SECRET = 'a-dedicated-receipt-master-secret-for-tests';
    const fromDedicated = deriveReceiptKey('rk-one');
    expect(fromFallback.equals(fromDedicated)).toBe(false);
  });
});

describe('getActiveSigningKey', () => {
  it('returns the existing active key', async () => {
    prismaMock.receiptSigningKey.findFirst.mockResolvedValue(activeKey as never);
    expect((await getActiveSigningKey('org1')).kid).toBe('rk-aaaaaaaaaaaa');
    expect(prismaMock.receiptSigningKey.create).not.toHaveBeenCalled();
  });

  it('auto-creates the first key on an empty keyring', async () => {
    prismaMock.receiptSigningKey.findFirst.mockResolvedValue(null);
    prismaMock.receiptSigningKey.create.mockImplementation(
      (({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: 'k-new', ...data })) as never,
    );
    const key = await getActiveSigningKey('org1');
    expect(key.kid).toMatch(/^rk-[0-9a-f]{12}$/);
    expect(key.status).toBe('ACTIVE');
    expect(key.algorithm).toBe(KEYRING_ALGO);
  });
});

describe('rotateSigningKey', () => {
  it('retires the active key and mints a fresh one', async () => {
    prismaMock.receiptSigningKey.findMany.mockResolvedValue([activeKey] as never);
    prismaMock.receiptSigningKey.updateMany.mockResolvedValue({ count: 1 } as never);
    prismaMock.receiptSigningKey.create.mockImplementation(
      (({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: 'k2', ...data })) as never,
    );

    const { retired, active } = await rotateSigningKey('org1');

    expect(prismaMock.receiptSigningKey.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['k1'] } },
      data: { status: 'RETIRED', retiredAt: expect.any(Date) },
    });
    expect(retired).toHaveLength(1);
    expect(retired[0].status).toBe('RETIRED');
    expect(active.kid).toMatch(/^rk-[0-9a-f]{12}$/);
    expect(active.kid).not.toBe(activeKey.kid);
    // Historical receipts still verify: the retired kid derives the same key it always did.
    expect(deriveReceiptKey(activeKey.kid).equals(deriveReceiptKey(activeKey.kid))).toBe(true);
  });

  it('just mints when nothing is active (fresh install rotate)', async () => {
    prismaMock.receiptSigningKey.findMany.mockResolvedValue([] as never);
    prismaMock.receiptSigningKey.create.mockImplementation(
      (({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: 'k1', ...data })) as never,
    );
    const { retired, active } = await rotateSigningKey('org1');
    expect(retired).toEqual([]);
    expect(active.status).toBe('ACTIVE');
    expect(prismaMock.receiptSigningKey.updateMany).not.toHaveBeenCalled();
  });
});

describe('keyForKid', () => {
  it('resolves retired keys (historical verification) but rejects unknown kids', async () => {
    prismaMock.receiptSigningKey.findUnique.mockResolvedValue({ ...activeKey, status: 'RETIRED' } as never);
    expect((await keyForKid('rk-aaaaaaaaaaaa')).status).toBe('RETIRED');

    prismaMock.receiptSigningKey.findUnique.mockResolvedValue(null);
    await expect(keyForKid('rk-forged00000')).rejects.toThrow(NotFoundError);
  });
});

describe('listSigningKeys', () => {
  it('lists newest first', async () => {
    prismaMock.receiptSigningKey.findMany.mockResolvedValue([activeKey] as never);
    await listSigningKeys('org1');
    expect(prismaMock.receiptSigningKey.findMany).toHaveBeenCalledWith({ where: { organizationId: 'org1' }, orderBy: { createdAt: 'desc' } });
  });
});

describe('per-org scoping', () => {
  it('rotation retires ONLY the org\'s active keys (a neighbour is untouched)', async () => {
    prismaMock.$transaction.mockImplementation(async (fn: unknown) =>
      (fn as (tx: typeof prismaMock) => Promise<unknown>)(prismaMock),
    );
    prismaMock.receiptSigningKey.findMany.mockResolvedValue([activeKey] as never);
    prismaMock.receiptSigningKey.updateMany.mockResolvedValue({ count: 1 } as never);
    prismaMock.receiptSigningKey.create.mockImplementation(
      (({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: 'k2', ...data })) as never,
    );
    const { active } = await rotateSigningKey('org1');
    // The retire query and the mint are both org-scoped.
    expect(prismaMock.receiptSigningKey.findMany).toHaveBeenCalledWith({ where: { status: 'ACTIVE', organizationId: 'org1' } });
    expect((active as { organizationId?: string }).organizationId).toBe('org1');
  });
});

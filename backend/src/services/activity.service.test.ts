import './../test/prismaMock';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import { UserType } from '@prisma/client';
import { logActivity } from './activity.service';

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.activity.create.mockResolvedValue({ id: 'act1' } as never);
});

describe('logActivity — actorType capture', () => {
  it('uses an explicitly provided actorType (no derive) while stamping the actor org — PR1', async () => {
    // Tenancy changed the contract: the actor row is ALWAYS fetched (one PK
    // select) because the org is stamped at write time. A provided actorType
    // is still authoritative — the fetch only feeds userType-derive + org.
    prismaMock.user.findUnique.mockResolvedValue({ userType: UserType.HUMAN, organizationId: 'org-1' } as never);
    await logActivity({ userId: 'a1', action: 'moved_task', actorType: UserType.AGENT });
    expect(prismaMock.activity.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ actorType: UserType.AGENT, organizationId: 'org-1' }),
      }),
    );
  });

  it('derives AGENT from the actor when not provided', async () => {
    prismaMock.user.findUnique.mockResolvedValue({ userType: UserType.AGENT, organizationId: 'org-1' } as never);
    await logActivity({ userId: 'a1', action: 'created_comment' });
    expect(prismaMock.activity.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ actorType: UserType.AGENT, organizationId: 'org-1' }),
      }),
    );
  });

  it('skips the write (never throws) when the actor is gone — fire-and-forget path, PR1', async () => {
    // Pre-tenancy this defaulted to HUMAN and wrote anyway (an FK violation
    // waiting to happen). With the org stamped from the actor there is no
    // tenant to attribute a ghost write to — the fire-and-forget path warns
    // and skips instead.
    prismaMock.user.findUnique.mockResolvedValue(null as never);
    await expect(logActivity({ userId: 'ghost', action: 'logged_in' })).resolves.toBeUndefined();
    expect(prismaMock.activity.create).not.toHaveBeenCalled();
  });

  it('throws (rolling the tx back) when the actor is gone inside a transaction — PR1', async () => {
    const tx = {
      activity: { create: vi.fn() },
      user: { findUnique: vi.fn().mockResolvedValue(null) },
    };
    await expect(
      logActivity({ userId: 'ghost', action: 'deleted_task' }, tx as never),
    ).rejects.toThrow(/actor ghost not found/);
    expect(tx.activity.create).not.toHaveBeenCalled();
  });

  it('captures actorType in a transactional write too', async () => {
    const tx = {
      activity: { create: vi.fn().mockResolvedValue({ id: 'act2' }) },
      user: { findUnique: vi.fn().mockResolvedValue({ userType: UserType.HUMAN }) },
    };
    await logActivity({ userId: 'h1', action: 'deleted_task' }, tx as never);
    expect(tx.activity.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ actorType: UserType.HUMAN }) }),
    );
  });
});

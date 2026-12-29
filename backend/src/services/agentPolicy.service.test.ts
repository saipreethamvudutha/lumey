import '../test/prismaMock';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import { UserType } from '@prisma/client';
import { NotFoundError, ValidationError } from '../utils/errors';
import { resolveEffectivePolicy, upsertAgentPolicy, listAgentPolicyVersions } from './agentPolicy.service';

beforeEach(() => {
  vi.clearAllMocks();
  // upsertAgentPolicy wraps policy write + version snapshot in one transaction.
  prismaMock.$transaction.mockImplementation(async (fn: unknown) =>
    (fn as (tx: typeof prismaMock) => Promise<unknown>)(prismaMock),
  );
  prismaMock.agentPolicyVersion.aggregate.mockResolvedValue({ _max: { version: null } } as never);
  prismaMock.agentPolicyVersion.create.mockResolvedValue({ id: 'v1' } as never);
});

describe('resolveEffectivePolicy', () => {
  it('returns an unrestricted, fully-defaulted policy when no row exists', async () => {
    prismaMock.agentPolicy.findUnique.mockResolvedValue(null as never);
    expect(await resolveEffectivePolicy('a1')).toEqual({
      enabled: true, allowedTools: null, maxRunTokens: null, maxRunSteps: null, subAgentMaxTokens: null, subAgentMaxSteps: null, model: null,
      modelTier: null, canMoveCards: true, autonomous: false, maxDailyTokens: null,
    });
  });

  it('maps a stored row (allowlist + caps)', async () => {
    prismaMock.agentPolicy.findUnique.mockResolvedValue({
      enabled: false, allowedTools: ['read_file', 'write_file'], maxRunTokens: 50_000, maxRunSteps: 12, subAgentMaxTokens: null, subAgentMaxSteps: null, model: 'qwen',
      modelTier: 'LOCAL', canMoveCards: false, autonomous: true, maxDailyTokens: 9_000,
    } as never);
    expect(await resolveEffectivePolicy('a1')).toEqual({
      enabled: false, allowedTools: ['read_file', 'write_file'], maxRunTokens: 50_000, maxRunSteps: 12, subAgentMaxTokens: null, subAgentMaxSteps: null, model: 'qwen',
      modelTier: 'LOCAL', canMoveCards: false, autonomous: true, maxDailyTokens: 9_000,
    });
  });
});

describe('upsertAgentPolicy', () => {
  it('rejects a non-agent user', async () => {
    prismaMock.user.findUnique.mockResolvedValue({ userType: UserType.HUMAN } as never);
    await expect(upsertAgentPolicy('h1', { enabled: false })).rejects.toBeInstanceOf(ValidationError);
    expect(prismaMock.agentPolicy.upsert).not.toHaveBeenCalled();
  });

  it('throws NotFoundError for a missing user', async () => {
    prismaMock.user.findUnique.mockResolvedValue(null as never);
    await expect(upsertAgentPolicy('nope', {})).rejects.toBeInstanceOf(NotFoundError);
  });

  it('rejects a non-positive maxRunTokens', async () => {
    prismaMock.user.findUnique.mockResolvedValue({ userType: UserType.AGENT } as never);
    await expect(upsertAgentPolicy('a1', { maxRunTokens: 0 })).rejects.toBeInstanceOf(ValidationError);
  });

  it('upserts a valid policy for an agent', async () => {
    prismaMock.user.findUnique.mockResolvedValue({ userType: UserType.AGENT } as never);
    prismaMock.agentPolicy.upsert.mockResolvedValue({
      id: 'p1', enabled: true, allowedTools: ['read_file'], maxRunTokens: 50_000, maxRunSteps: null, model: null,
    } as never);
    await upsertAgentPolicy('a1', { allowedTools: ['read_file'], maxRunTokens: 50_000 });
    expect(prismaMock.agentPolicy.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'a1' } }),
    );
  });

  it('appends a version-1 snapshot of the RESULTING state, attributed to the caller (PR4)', async () => {
    prismaMock.user.findUnique.mockResolvedValue({ userType: UserType.AGENT } as never);
    prismaMock.agentPolicy.upsert.mockResolvedValue({
      id: 'p1', enabled: false, allowedTools: ['read_file'], maxRunTokens: 50_000, maxRunSteps: 12, model: 'qwen',
    } as never);

    await upsertAgentPolicy('a1', { enabled: false }, 'admin-1');

    expect(prismaMock.agentPolicyVersion.create).toHaveBeenCalledWith({
      data: {
        agentPolicyId: 'p1',
        version: 1,
        snapshot: { enabled: false, allowedTools: ['read_file'], maxRunTokens: 50_000, maxRunSteps: 12, model: 'qwen' },
        changedById: 'admin-1',
      },
    });
  });

  it('increments the version number from the latest snapshot', async () => {
    prismaMock.user.findUnique.mockResolvedValue({ userType: UserType.AGENT } as never);
    prismaMock.agentPolicy.upsert.mockResolvedValue({
      id: 'p1', enabled: true, allowedTools: null, maxRunTokens: null, maxRunSteps: null, model: null,
    } as never);
    prismaMock.agentPolicyVersion.aggregate.mockResolvedValue({ _max: { version: 7 } } as never);

    await upsertAgentPolicy('a1', { enabled: true }, 'admin-1');

    expect(prismaMock.agentPolicyVersion.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ version: 8 }) }),
    );
  });
});

describe('listAgentPolicyVersions', () => {
  it('returns [] when the agent has never had a policy', async () => {
    prismaMock.agentPolicy.findUnique.mockResolvedValue(null as never);
    expect(await listAgentPolicyVersions('a1')).toEqual([]);
    expect(prismaMock.agentPolicyVersion.findMany).not.toHaveBeenCalled();
  });

  it('lists versions newest first with changer names resolved', async () => {
    prismaMock.agentPolicy.findUnique.mockResolvedValue({ id: 'p1' } as never);
    prismaMock.agentPolicyVersion.findMany.mockResolvedValue([
      { id: 'v2', version: 2, snapshot: { enabled: false }, changedById: 'u1', createdAt: new Date('2026-07-04T10:00:00Z') },
      { id: 'v1', version: 1, snapshot: { enabled: true }, changedById: null, createdAt: new Date('2026-07-01T10:00:00Z') },
    ] as never);
    prismaMock.user.findMany.mockResolvedValue([{ id: 'u1', name: 'Admin One' }] as never);

    const versions = await listAgentPolicyVersions('a1');

    expect(prismaMock.agentPolicyVersion.findMany).toHaveBeenCalledWith({
      where: { agentPolicyId: 'p1' },
      orderBy: { version: 'desc' },
    });
    expect(versions[0]).toMatchObject({ version: 2, changedBy: { id: 'u1', name: 'Admin One' } });
    expect(versions[1]).toMatchObject({ version: 1, changedBy: null });
  });
});

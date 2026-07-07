import './../test/prismaMock';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import { recordAutonomyGrant, listAutonomyGrants } from './autonomyGrant.service';

beforeEach(() => vi.clearAllMocks());

describe('recordAutonomyGrant', () => {
  it('records an initial grant with a null fromMode', async () => {
    prismaMock.autonomyGrant.create.mockResolvedValue({ id: 'g1' } as never);
    await recordAutonomyGrant({ taskId: 't1', toMode: 'EXECUTE_WITH_APPROVAL', changedById: 'u1' });
    expect(prismaMock.autonomyGrant.create).toHaveBeenCalledWith({
      data: { taskId: 't1', toMode: 'EXECUTE_WITH_APPROVAL', fromMode: null, changedById: 'u1' },
    });
  });

  it('records a change with from → to and the actor', async () => {
    prismaMock.autonomyGrant.create.mockResolvedValue({ id: 'g2' } as never);
    await recordAutonomyGrant({ taskId: 't1', fromMode: 'SUGGEST', toMode: 'EXECUTE', changedById: 'u2' });
    expect(prismaMock.autonomyGrant.create).toHaveBeenCalledWith({
      data: { taskId: 't1', toMode: 'EXECUTE', fromMode: 'SUGGEST', changedById: 'u2' },
    });
  });
});

describe('listAutonomyGrants', () => {
  it('returns a task\'s grants newest-first with the actor name', async () => {
    prismaMock.autonomyGrant.findMany.mockResolvedValue([{ id: 'g2' }] as never);
    await listAutonomyGrants('t1');
    expect(prismaMock.autonomyGrant.findMany).toHaveBeenCalledWith({
      where: { taskId: 't1' },
      orderBy: { createdAt: 'desc' },
      include: { changedBy: { select: { id: true, name: true } } },
    });
  });
});

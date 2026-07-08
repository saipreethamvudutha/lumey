import './../test/prismaMock';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import { ingestIntakeItem } from './intake.service';
import { NotFoundError, ValidationError } from '../utils/errors';

const { createTaskSpy } = vi.hoisted(() => ({ createTaskSpy: vi.fn() }));
vi.mock('./task.service', () => ({ createTask: createTaskSpy }));

beforeEach(() => {
  vi.clearAllMocks();
  createTaskSpy.mockResolvedValue({ id: 'task1' });
  prismaMock.project.findFirst.mockResolvedValue({ id: 'p1', organizationId: 'org1' } as never);
  prismaMock.projectMember.findFirst.mockResolvedValue({ userId: 'admin1' } as never);
  prismaMock.task.findFirst.mockResolvedValue(null as never);
});

describe('ingestIntakeItem', () => {
  it('requires a project reference', async () => {
    await expect(ingestIntakeItem({ title: 'x' })).rejects.toBeInstanceOf(ValidationError);
  });

  it('404s on an unknown project', async () => {
    prismaMock.project.findFirst.mockResolvedValue(null as never);
    await expect(ingestIntakeItem({ projectSlug: 'nope', title: 'x' })).rejects.toBeInstanceOf(NotFoundError);
  });

  it('creates a BACKLOG task labeled with its source and records the origin', async () => {
    const result = await ingestIntakeItem({
      projectSlug: 'acme', title: 'Customers want CSV export',
      description: 'Asked twice this week.', source: 'Slack', submittedBy: '#feature-requests',
    });
    expect(result).toEqual({ taskId: 'task1', duplicate: false });
    expect(createTaskSpy).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({
        title: 'Customers want CSV export',
        status: 'BACKLOG', // triage first — intake never auto-dispatches
        labels: ['intake', 'slack'], // source normalised to a safe label
        description: expect.stringContaining('Submitted via slack intake by #feature-requests'),
      }),
      'admin1',
      'ADMIN',
    );
  });

  it('is idempotent on externalRef — a redelivery returns the existing task', async () => {
    prismaMock.task.findFirst.mockResolvedValue({ id: 'existing1' } as never);
    const result = await ingestIntakeItem({ projectId: 'p1', title: 'dup', source: 'email', externalRef: 'msg-42' });
    expect(result).toEqual({ taskId: 'existing1', duplicate: true });
    expect(createTaskSpy).not.toHaveBeenCalled();
    expect(prismaMock.task.findFirst).toHaveBeenCalledWith({
      where: { projectId: 'p1', labels: { has: 'intake:email:22ca0cc9586a0c8e0644939617f12c52' } },
      select: { id: true },
    });
  });

  it('falls back to an org SUPER_ADMIN when the project has no admin member', async () => {
    prismaMock.projectMember.findFirst.mockResolvedValue(null as never);
    prismaMock.user.findFirst.mockResolvedValue({ id: 'root1' } as never);
    await ingestIntakeItem({ projectId: 'p1', title: 'x' });
    expect(createTaskSpy).toHaveBeenCalledWith('p1', expect.anything(), 'root1', 'ADMIN');
  });
});

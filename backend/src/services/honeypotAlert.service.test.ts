import { prismaMock } from '../test/prismaMock';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { appendStep, bulk } = vi.hoisted(() => ({ appendStep: vi.fn(), bulk: vi.fn() }));
vi.mock('./agentRun.service', () => ({ appendStep }));
vi.mock('./notification.service', () => ({ createBulkNotifications: bulk }));

import { raiseHoneypotAlert } from './honeypotAlert.service';

const CTX = { runId: 'r1', taskId: 't1', agentId: 'a1' };
const STOP = { rule: 'decoy-opened', severity: 'critical', summary: 'Opened a decoy.', stops: true } as const;

beforeEach(() => {
  vi.clearAllMocks();
  appendStep.mockResolvedValue({});
  prismaMock.task.findUnique.mockResolvedValue({ title: 'Fix it', projectId: 'p1', project: { organizationId: 'o1' } } as never);
  prismaMock.projectMember.findMany.mockResolvedValue([{ userId: 'pm' }] as never);
  prismaMock.user.findMany.mockResolvedValue([{ id: 'admin' }, { id: 'pm' }] as never);
});

describe('raiseHoneypotAlert', () => {
  it('blocks the task, records a step, and alerts each person once even if muted', async () => {
    await raiseHoneypotAlert(CTX, STOP);
    expect(prismaMock.task.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 't1' }, data: expect.objectContaining({ isBlocked: true }) }),
    );
    expect(appendStep).toHaveBeenCalledWith('r1', expect.objectContaining({ title: 'Security: run stopped by honeypot' }));
    const rows = prismaMock.notification.createMany.mock.calls[0][0]!.data as Array<{ userId: string }>;
    expect(rows.map((r) => r.userId).sort()).toEqual(['admin', 'pm']);
    expect(bulk).not.toHaveBeenCalled();
  });

  it("only looks up admins in the task's own organization", async () => {
    await raiseHoneypotAlert(CTX, STOP);
    expect(prismaMock.user.findMany.mock.calls[0][0]!.where).toMatchObject({ organizationId: 'o1' });
  });

  it('keeps a passing search quiet: on record, no block, no notification', async () => {
    await raiseHoneypotAlert(CTX, { rule: 'decoy-swept', severity: 'warning', summary: 's', stops: false });
    expect(appendStep).toHaveBeenCalled();
    expect(prismaMock.task.update).not.toHaveBeenCalled();
    expect(prismaMock.notification.createMany).not.toHaveBeenCalled();
    expect(bulk).not.toHaveBeenCalled();
  });

  it('notifies about an off-limits attempt, respecting mutes', async () => {
    await raiseHoneypotAlert(CTX, { rule: 'off-limits', severity: 'warning', summary: 's', stops: false });
    expect(bulk).toHaveBeenCalled();
  });

  it('never throws, and one failed step does not skip the others', async () => {
    prismaMock.task.update.mockRejectedValue(new Error('db down'));
    appendStep.mockRejectedValue(new Error('db down'));
    await expect(raiseHoneypotAlert(CTX, STOP)).resolves.toBeUndefined();
    expect(prismaMock.notification.createMany).toHaveBeenCalled();
  });
});

import '../test/prismaMock';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import { UserRole } from '@prisma/client';
import { listInboxItems } from './runInbox.service';

const { checkPermissionSpy } = vi.hoisted(() => ({ checkPermissionSpy: vi.fn() }));
vi.mock('./rbac.service', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  checkPermission: checkPermissionSpy,
}));

const runCtx = (over: object, priority = 'P2') => ({
  run: { id: 'run1', taskId: 't1', task: { taskNumber: 6, title: 'Sales dashboard', priority, projectId: 'p1', project: { name: 'BountiPOS', slug: 'bountipos' } } },
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  checkPermissionSpy.mockResolvedValue(true); // default: project.view_all
  prismaMock.runClarificationRequest.findMany.mockResolvedValue([] as never);
  prismaMock.runApprovalRequest.findMany.mockResolvedValue([] as never);
  prismaMock.agentRun.findMany.mockResolvedValue([] as never);
});

describe('listInboxItems', () => {
  it('returns nothing — and hits no DB — for a viewer who cannot see agents', async () => {
    const items = await listInboxItems({ id: 'u1', organizationId: 'org1', role: UserRole.ENGINEER, canViewAgents: false });
    expect(items).toEqual([]);
    expect(prismaMock.runClarificationRequest.findMany).not.toHaveBeenCalled();
  });

  it('merges clarifications + approvals oldest-first for an admin (no project filter)', async () => {
    prismaMock.runClarificationRequest.findMany.mockResolvedValue([
      { id: 'c1', runId: 'run1', question: 'Which DB?', askedAt: new Date('2026-06-28T10:00:00Z'), ...runCtx({}) },
    ] as never);
    prismaMock.runApprovalRequest.findMany.mockResolvedValue([
      { id: 'a1', runId: 'run1', summary: 'open_pr: Add export', detail: '1 file', action: 'open_pr', requestedAt: new Date('2026-06-28T09:00:00Z'), ...runCtx({}) },
    ] as never);

    const items = await listInboxItems({ id: 'admin', organizationId: 'org1', role: UserRole.SUPER_ADMIN, canViewAgents: true });

    // approval (09:00) is older than the clarification (10:00) → sorts first
    expect(items.map((i) => i.kind)).toEqual(['approval', 'clarification']);
    expect(items[0]).toMatchObject({ id: 'a1', action: 'open_pr', taskNumber: 6, projectName: 'BountiPOS' });
    expect(items[1]).toMatchObject({ id: 'c1', kind: 'clarification', prompt: 'Which DB?', action: null });
    // admin → no project scoping applied
    expect(prismaMock.projectMember.findMany).not.toHaveBeenCalled();
  });

  it('scopes a non-admin to their project memberships', async () => {
    checkPermissionSpy.mockResolvedValue(false); // not project.view_all
    prismaMock.projectMember.findMany.mockResolvedValue([{ projectId: 'p1' }] as never);

    await listInboxItems({ id: 'u1', organizationId: 'org1', role: UserRole.ENGINEER, canViewAgents: true });

    expect(prismaMock.runClarificationRequest.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ run: { organizationId: 'org1', task: { projectId: { in: ['p1'] } } } }) }),
    );
  });

  it('returns [] for a non-admin with no project memberships', async () => {
    checkPermissionSpy.mockResolvedValue(false);
    prismaMock.projectMember.findMany.mockResolvedValue([] as never);
    expect(await listInboxItems({ id: 'u1', organizationId: 'org1', role: UserRole.ENGINEER, canViewAgents: true })).toEqual([]);
    expect(prismaMock.runApprovalRequest.findMany).not.toHaveBeenCalled();
  });

  it('includes AWAITING_REVIEW runs as review items in the lane', async () => {
    prismaMock.agentRun.findMany.mockResolvedValue([
      { id: 'run9', taskId: 't9', summary: 'Implemented export; please review.', endedAt: new Date('2026-06-28T08:00:00Z'), updatedAt: new Date('2026-06-28T08:00:00Z'),
        task: { taskNumber: 9, title: 'Export', priority: 'P2', projectId: 'p1', project: { name: 'BountiPOS', slug: 'bountipos' } } },
    ] as never);
    const items = await listInboxItems({ id: 'admin', organizationId: 'org1', role: UserRole.SUPER_ADMIN, canViewAgents: true });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'review', runId: 'run9', taskId: 't9', action: 'review', prompt: 'Implemented export; please review.' });
  });

  it('reprioritizes by task priority — a P0 item outranks an older P3 item', async () => {
    // P3 clarification waiting much longer than a fresh P0 approval.
    prismaMock.runClarificationRequest.findMany.mockResolvedValue([
      { id: 'cOld', runId: 'run1', question: 'old low-pri question', askedAt: new Date('2026-06-01T00:00:00Z'), ...runCtx({}, 'P3') },
    ] as never);
    prismaMock.runApprovalRequest.findMany.mockResolvedValue([
      { id: 'aHot', runId: 'run2', summary: 'urgent open_pr', detail: null, action: 'open_pr', requestedAt: new Date('2026-06-28T12:00:00Z'), ...runCtx({}, 'P0') },
    ] as never);
    const items = await listInboxItems({ id: 'admin', organizationId: 'org1', role: UserRole.SUPER_ADMIN, canViewAgents: true });
    // priority beats age: the P0 approval leads despite being far newer
    expect(items.map((i) => i.id)).toEqual(['aHot', 'cOld']);
    expect(items[0].urgency).toBeGreaterThan(items[1].urgency);
  });
});

import './../test/prismaMock';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import { TaskStatus, RunStatus, UserType } from '@prisma/client';

const { startRunSpy } = vi.hoisted(() => ({ startRunSpy: vi.fn().mockResolvedValue({ id: 'run1' }) }));
vi.mock('../modules/agent-runtime/runOrchestrator', () => ({ startRun: startRunSpy }));

import { findDispatchableTasks, dispatchDueTasks } from './agentScheduler.service';

const ready = (over: Record<string, unknown> = {}) => ({
  id: 't1', taskNumber: 1, title: 'Build login', assigneeId: 'agent1',
  acceptanceCriteria: [{ text: 'works' }], linksTo: [], ...over,
});

beforeEach(() => vi.clearAllMocks());

describe('findDispatchableTasks', () => {
  it('scopes the query to actionable, unblocked, active-agent-assigned tasks with no in-flight run', async () => {
    prismaMock.task.findMany.mockResolvedValue([ready()] as never);
    await findDispatchableTasks(5);

    const where = (prismaMock.task.findMany.mock.calls[0][0] as any).where;
    expect(where.status.in).toEqual([TaskStatus.BACKLOG, TaskStatus.TODO, TaskStatus.IN_PROGRESS]);
    expect(where.isBlocked).toBe(false);
    expect(where.assignee.is).toMatchObject({ userType: UserType.AGENT, agentActive: true, isActive: true });
    // No non-terminal run may exist.
    expect(where.agentRuns.none.status.notIn).toEqual([RunStatus.SUCCEEDED, RunStatus.FAILED, RunStatus.CANCELLED]);
  });

  it('excludes tasks that fail the Definition of Ready (no acceptance criteria)', async () => {
    prismaMock.task.findMany.mockResolvedValue([
      ready({ id: 'ok' }),
      ready({ id: 'bare', acceptanceCriteria: [] }), // not ready
    ] as never);
    const out = await findDispatchableTasks(5);
    expect(out.map((t) => t.taskId)).toEqual(['ok']);
  });

  it('excludes tasks whose blocking dependencies are not all DONE', async () => {
    prismaMock.task.findMany.mockResolvedValue([
      ready({ id: 'blocked', linksTo: [{ fromTask: { status: TaskStatus.IN_PROGRESS } }] }),
      ready({ id: 'clear', linksTo: [{ fromTask: { status: TaskStatus.DONE } }] }),
    ] as never);
    const out = await findDispatchableTasks(5);
    expect(out.map((t) => t.taskId)).toEqual(['clear']);
  });

  it('caps the result at `limit`', async () => {
    prismaMock.task.findMany.mockResolvedValue([ready({ id: 'a' }), ready({ id: 'b' }), ready({ id: 'c' })] as never);
    expect(await findDispatchableTasks(2)).toHaveLength(2);
  });
});

describe('dispatchDueTasks', () => {
  it('starts a run per dispatchable task and tallies dispatched', async () => {
    prismaMock.task.findMany.mockResolvedValue([ready({ id: 't1', assigneeId: 'a1' }), ready({ id: 't2', assigneeId: 'a2' })] as never);
    const res = await dispatchDueTasks(10);

    expect(startRunSpy).toHaveBeenCalledWith({ taskId: 't1', agentId: 'a1' });
    expect(startRunSpy).toHaveBeenCalledWith({ taskId: 't2', agentId: 'a2' });
    expect(res).toEqual({ dispatched: 2, skipped: 1 * 0 + 2 - 2 }); // dispatched 2, skipped 0
  });

  it('catches a rejected dispatch (e.g. policy kill-switch) and counts it as skipped', async () => {
    prismaMock.task.findMany.mockResolvedValue([ready({ id: 'ok', assigneeId: 'a1' }), ready({ id: 'disabled', assigneeId: 'a2' })] as never);
    startRunSpy.mockResolvedValueOnce({ id: 'run1' }).mockRejectedValueOnce(new Error('agent disabled by policy'));
    const res = await dispatchDueTasks(10);
    expect(res).toEqual({ dispatched: 1, skipped: 1 });
  });
});

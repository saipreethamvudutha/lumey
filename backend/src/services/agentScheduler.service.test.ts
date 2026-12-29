import './../test/prismaMock';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import { TaskStatus, RunStatus, UserType } from '@prisma/client';

const { startRunSpy } = vi.hoisted(() => ({ startRunSpy: vi.fn().mockResolvedValue({ id: 'run1' }) }));
vi.mock('../modules/agent-runtime/runOrchestrator', () => ({ startRun: startRunSpy }));

import { findDispatchableTasks, dispatchDueTasks, triedEnough } from './agentScheduler.service';

const ready = (over: Record<string, unknown> = {}) => ({
  id: 't1', taskNumber: 1, title: 'Build login', assigneeId: 'agent1',
  acceptanceCriteria: [{ text: 'works' }], linksTo: [], agentRuns: [], statusHistory: [], ...over,
});

beforeEach(() => vi.clearAllMocks());

describe('findDispatchableTasks', () => {
  it('scopes the query to actionable, unblocked, active-agent-assigned tasks with no in-flight run', async () => {
    prismaMock.task.findMany.mockResolvedValue([ready()] as never);
    await findDispatchableTasks(5);

    const where = (prismaMock.task.findMany.mock.calls[0][0] as any).where;
    expect(where.status.in).toEqual([TaskStatus.BACKLOG, TaskStatus.TODO, TaskStatus.IN_PROGRESS]);
    expect(where.isBlocked).toBe(false);
    expect(where.assignee.is).toMatchObject({ userType: UserType.AGENT, agentActive: true, isActive: true, agentPolicy: { is: { autonomous: true, enabled: true } } });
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

describe('triedEnough', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
  const run = (minute: number, status: RunStatus = RunStatus.FAILED, requestedById: string | null = null) => ({ status, requestedById, createdAt: at(minute) });
  it('stops after two tries of its own', () => {
    expect(triedEnough([run(1)])).toBe(false);
    expect(triedEnough([run(2), run(1)])).toBe(true);
  });
  it('starts counting again when a person runs it or moves the card', () => {
    expect(triedEnough([run(3), run(2, RunStatus.FAILED, 'someone'), run(1)])).toBe(false);
    expect(triedEnough([run(3), run(2), run(1)], at(3))).toBe(false);
  });
  it('leaves a run alone that someone cancelled', () => {
    expect(triedEnough([run(1, RunStatus.CANCELLED)])).toBe(true);
  });
});

describe('dispatchDueTasks', () => {
  beforeEach(() => {
    // This server gets the sweep lock.
    prismaMock.$queryRaw.mockResolvedValue([{ mine: true }] as never);
    prismaMock.$transaction.mockImplementation(((run: (tx: unknown) => unknown) => run(prismaMock)) as never);
  });
  it('starts a run per dispatchable task and tallies dispatched', async () => {
    prismaMock.task.findMany.mockResolvedValue([ready({ id: 't1', assigneeId: 'a1' }), ready({ id: 't2', assigneeId: 'a2' })] as never);
    const res = await dispatchDueTasks(10);

    expect(startRunSpy).toHaveBeenCalledWith({ taskId: 't1', agentId: 'a1', autonomous: true });
    expect(startRunSpy).toHaveBeenCalledWith({ taskId: 't2', agentId: 'a2', autonomous: true });
    expect(res).toEqual({ dispatched: 2, skipped: 1 * 0 + 2 - 2 }); // dispatched 2, skipped 0
  });

  it('catches a rejected dispatch (e.g. policy kill-switch) and counts it as skipped', async () => {
    prismaMock.task.findMany.mockResolvedValue([ready({ id: 'ok', assigneeId: 'a1' }), ready({ id: 'disabled', assigneeId: 'a2' })] as never);
    startRunSpy.mockResolvedValueOnce({ id: 'run1' }).mockRejectedValueOnce(new Error('agent disabled by policy'));
    const res = await dispatchDueTasks(10);
    expect(res).toEqual({ dispatched: 1, skipped: 1 });
  });
});

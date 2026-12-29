import './../test/prismaMock';
import { describe, it, expect, beforeEach } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import { RunStatus, RunStepType } from '@prisma/client';
import {
  createRun,
  transitionRun,
  appendStep,
  getRun,
  listRunsForTask,
  getAgentTasksFiled,
  incrementAgentTasksFiled,
} from './agentRun.service';
import { ValidationError, NotFoundError, ConflictError } from '../utils/errors';

beforeEach(() => {
  // $transaction invokes its callback with the mock as the tx client.
  (prismaMock.$transaction as any).mockImplementation(async (cb: any) => cb(prismaMock));
  // Default: no prior events/steps → sequence starts at 1.
  prismaMock.runEvent.findFirst.mockResolvedValue(null as any);
  prismaMock.runStep.findFirst.mockResolvedValue(null as any);
  prismaMock.runEvent.create.mockResolvedValue({ id: 'ev' } as any);
});

describe('createRun', () => {
  it('creates a QUEUED run stamped with the task project\'s org, and records run.created at seq 1', async () => {
    // Tenancy (PR1): createRun resolves the task's project org and stamps it.
    prismaMock.task.findUnique.mockResolvedValue({ project: { organizationId: 'org-1' } } as any);
    prismaMock.agentRun.create.mockResolvedValue({ id: 'r1', taskId: 't1', agentId: 'a1' } as any);

    const run = await createRun({ taskId: 't1', agentId: 'a1' });

    expect(prismaMock.agentRun.create).toHaveBeenCalledWith({
      data: { taskId: 't1', agentId: 'a1', organizationId: 'org-1', adapterId: 'native', model: null, priority: 0, missionStepId: null, requestedById: null, autonomous: false },
    });
    expect(prismaMock.runEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ runId: 'r1', seq: 1, type: 'run.created' }),
    });
    expect(run.id).toBe('r1');
  });

  it('rejects a run for a nonexistent task before touching agent_runs — PR1', async () => {
    prismaMock.task.findUnique.mockResolvedValue(null as any);
    await expect(createRun({ taskId: 'ghost', agentId: 'a1' })).rejects.toThrow(/Task not found/);
    expect(prismaMock.agentRun.create).not.toHaveBeenCalled();
  });
});

describe('transitionRun', () => {
  it('moves QUEUED → RUNNING and stamps startedAt', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({
      id: 'r1',
      taskId: 't1',
      status: RunStatus.QUEUED,
      startedAt: null,
    } as any);
    prismaMock.agentRun.updateMany.mockResolvedValue({ count: 1 } as any);

    await transitionRun('r1', RunStatus.RUNNING);

    const call = prismaMock.agentRun.updateMany.mock.calls[0][0] as any;
    expect(call.where).toEqual({ id: 'r1', status: RunStatus.QUEUED }); // CAS on the validated state
    const data = call.data;
    expect(data.status).toBe(RunStatus.RUNNING);
    expect(data.startedAt).toBeInstanceOf(Date);
    expect(data.endedAt).toBeUndefined();
  });

  it('stamps endedAt + summary on a terminal transition', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({
      id: 'r1',
      taskId: 't1',
      status: RunStatus.RUNNING,
      startedAt: new Date(),
    } as any);
    prismaMock.agentRun.updateMany.mockResolvedValue({ count: 1 } as any);

    await transitionRun('r1', RunStatus.SUCCEEDED, { summary: 'done' });

    const data = (prismaMock.agentRun.updateMany.mock.calls[0][0] as any).data;
    expect(data.status).toBe(RunStatus.SUCCEEDED);
    expect(data.endedAt).toBeInstanceOf(Date);
    expect(data.summary).toBe('done');
  });

  it('rejects an illegal transition and does not write', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({
      id: 'r1',
      taskId: 't1',
      status: RunStatus.SUCCEEDED,
    } as any);

    await expect(transitionRun('r1', RunStatus.RUNNING)).rejects.toBeInstanceOf(ValidationError);
    expect(prismaMock.agentRun.update).not.toHaveBeenCalled();
  });

  it('throws ConflictError when the status moved under the transition (lost CAS race)', async () => {
    prismaMock.agentRun.findUnique
      .mockResolvedValueOnce({ id: 'r1', taskId: 't1', status: RunStatus.AWAITING_REVIEW } as any)
      .mockResolvedValueOnce({ status: RunStatus.SUCCEEDED } as any); // re-read after the failed CAS
    prismaMock.agentRun.updateMany.mockResolvedValue({ count: 0 } as any); // someone else won

    await expect(transitionRun('r1', RunStatus.CANCELLED)).rejects.toBeInstanceOf(ConflictError);
  });

  it('throws NotFoundError when the run is missing', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue(null as any);
    await expect(transitionRun('nope', RunStatus.RUNNING)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('appendStep', () => {
  it('records a step with the next per-run sequence (seq 3 after 2)', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({ id: 'r1' } as any);
    prismaMock.runStep.findFirst.mockResolvedValue({ seq: 2 } as any);
    prismaMock.runStep.create.mockResolvedValue({ id: 's3', seq: 3, type: RunStepType.EDIT, title: 'x' } as any);

    const step = await appendStep('r1', { type: RunStepType.EDIT, title: 'x' });

    expect((prismaMock.runStep.create.mock.calls[0][0] as any).data.seq).toBe(3);
    expect(step.seq).toBe(3);
  });

  it('throws NotFoundError for a missing run', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue(null as any);
    await expect(appendStep('nope', { type: RunStepType.PLAN, title: 'x' })).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});

describe('getRun / listRunsForTask', () => {
  it('getRun throws NotFoundError when absent', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue(null as any);
    await expect(getRun('nope')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('listRunsForTask queries by task, newest first', async () => {
    prismaMock.agentRun.findMany.mockResolvedValue([] as any);
    await listRunsForTask('t1');
    expect(prismaMock.agentRun.findMany).toHaveBeenCalledWith({
      where: { taskId: 't1' },
      orderBy: { createdAt: 'desc' },
    });
  });
});

describe('agent create_task durable quota', () => {
  it('getAgentTasksFiled reads the persisted per-run count', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({ agentTasksFiled: 3 } as any);
    expect(await getAgentTasksFiled('r1')).toBe(3);
    expect(prismaMock.agentRun.findUnique).toHaveBeenCalledWith({
      where: { id: 'r1' },
      select: { agentTasksFiled: true },
    });
  });

  it('getAgentTasksFiled defaults to 0 for a missing run', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue(null as any);
    expect(await getAgentTasksFiled('gone')).toBe(0);
  });

  it('incrementAgentTasksFiled atomically bumps the run counter', async () => {
    prismaMock.agentRun.update.mockResolvedValue({} as any);
    await incrementAgentTasksFiled('r1');
    expect(prismaMock.agentRun.update).toHaveBeenCalledWith({
      where: { id: 'r1' },
      data: { agentTasksFiled: { increment: 1 } },
    });
  });
});

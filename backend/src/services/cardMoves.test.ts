import '../test/prismaMock';
import { beforeEach, describe, expect, it } from 'vitest';
import { RunStatus, TaskStatus } from '@prisma/client';
import { prismaMock } from '../test/prismaMock';
import { followWork, moveCardAsAgent, recordCardMove } from './cardMoves';

const card = (status: TaskStatus) => prismaMock.task.findUnique.mockResolvedValue({ status, projectId: 'p1', title: 'Card' } as never);
const policy = (p: object) => prismaMock.agentPolicy.findUnique.mockResolvedValue({ enabled: true, canMoveCards: true, ...p } as never);
const follow = (runTo: RunStatus) => followWork({ taskId: 't1', runTo, agentId: 'a1', runId: 'r1' });

beforeEach(() => {
  prismaMock.$transaction.mockImplementation((async (fn: (tx: unknown) => unknown) => fn(prismaMock)) as never);
  prismaMock.task.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.task.aggregate.mockResolvedValue({ _max: { sortOrder: 4 } } as never);
  prismaMock.user.findUnique.mockResolvedValue({ userType: 'AGENT', agentProfile: { ownerId: 'kim' }, agentPolicy: { canMoveCards: true } } as never);
  policy({});
});

describe('followWork: the card follows its run', () => {
  it('RUNNING pulls a TODO card into IN_PROGRESS and records the agent, its run and its overseer', async () => {
    card('TODO');
    expect(await follow('RUNNING')).toEqual({ moved: true });
    expect(prismaMock.task.updateMany).toHaveBeenCalledWith({ where: { id: 't1', status: 'TODO' }, data: { status: 'IN_PROGRESS', sortOrder: 5 } });
    expect(prismaMock.taskStatusHistory.create).toHaveBeenCalledWith({ data: expect.objectContaining({ changedBy: 'a1', actorType: 'AGENT', overseerId: 'kim', source: 'RUN', runId: 'r1', reason: 'Work started.' }) });
  });
  it('AWAITING_REVIEW pushes IN_PROGRESS to IN_REVIEW', async () => {
    card('IN_PROGRESS');
    expect(await follow('AWAITING_REVIEW')).toEqual({ moved: true });
    expect(prismaMock.task.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'IN_REVIEW', sortOrder: 5 } }));
  });
  it('finished work waits for the person who oversees the agent, but a mission does not ask for a second decision', async () => {
    prismaMock.agentProfile.findUnique.mockResolvedValue({ ownerId: 'kim' } as never);
    card('IN_PROGRESS');
    await follow('AWAITING_REVIEW');
    expect(prismaMock.task.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'IN_REVIEW', reviewerId: 'kim', reviewRequestedById: 'a1' }) }));
    await followWork({ taskId: 't1', runTo: 'AWAITING_REVIEW', agentId: 'a1', missionId: 'm1' });
    expect(prismaMock.task.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({ data: { status: 'IN_REVIEW', sortOrder: 5 } }));
  });
  it('never drags backward (IN_REVIEW stays put when a resumed run re-enters RUNNING)', async () => {
    card('IN_REVIEW');
    await follow('RUNNING');
    expect(prismaMock.task.updateMany).not.toHaveBeenCalled();
  });
  it('leaves a DONE card alone', async () => {
    card('DONE');
    await follow('AWAITING_REVIEW');
    expect(prismaMock.task.updateMany).not.toHaveBeenCalled();
  });
  it('does not move the card when a person has not allowed it', async () => {
    card('TODO');
    policy({ canMoveCards: false });
    expect(await follow('RUNNING')).toMatchObject({ moved: false });
    expect(prismaMock.task.updateMany).not.toHaveBeenCalled();
  });
});

describe('moveCardAsAgent', () => {
  it('never moves to Done, and never out of it', async () => {
    card('IN_REVIEW');
    expect(await moveCardAsAgent({ taskId: 't1', to: 'DONE', agentId: 'a1', source: 'AGENT_TOOL' })).toMatchObject({ moved: false });
    card('DONE');
    expect(await moveCardAsAgent({ taskId: 't1', to: 'TODO', agentId: 'a1', source: 'AGENT_TOOL' })).toMatchObject({ moved: false });
    expect(prismaMock.task.updateMany).not.toHaveBeenCalled();
  });
  it('records nothing when someone else moved the card first', async () => {
    card('TODO');
    prismaMock.task.updateMany.mockResolvedValue({ count: 0 });
    expect(await moveCardAsAgent({ taskId: 't1', to: 'IN_PROGRESS', agentId: 'a1', source: 'AGENT_TOOL' })).toMatchObject({ moved: false });
    expect(prismaMock.taskStatusHistory.create).not.toHaveBeenCalled();
  });
});

describe('recordCardMove', () => {
  it('refuses an agent at Done whichever door it came through', async () => {
    await expect(recordCardMove(prismaMock as never, { taskId: 't1', from: 'IN_REVIEW', to: 'DONE', actorId: 'a1', source: 'BOARD' })).rejects.toThrow(/Only a person/);
  });
});

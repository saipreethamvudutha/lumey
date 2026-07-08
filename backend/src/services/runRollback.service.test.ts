import './../test/prismaMock';
import os from 'os';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import { rollbackRun } from './runRollback.service';
import { ConflictError } from '../utils/errors';

const { transitionSpy, stepSpy, repoCfgSpy } = vi.hoisted(() => ({
  transitionSpy: vi.fn(),
  stepSpy: vi.fn(),
  repoCfgSpy: vi.fn(),
}));
vi.mock('./agentRun.service', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  transitionRun: transitionSpy,
  appendStep: stepSpy,
}));
vi.mock('./runRepoConfig.service', () => ({ resolveRunRepoConfig: repoCfgSpy }));

const gitCalls: string[][] = [];
const fakeGit = vi.fn(async (args: string[]) => {
  gitCalls.push(args);
  return { exitCode: 0, stderr: '' };
});

beforeEach(() => {
  vi.clearAllMocks();
  gitCalls.length = 0;
  repoCfgSpy.mockResolvedValue(null);
  transitionSpy.mockResolvedValue(undefined);
  stepSpy.mockResolvedValue(undefined);
  // Point the env fallback at a directory that certainly exists.
  process.env.LUMEY_RUN_REPO_PATH = os.tmpdir();
});
afterEach(() => {
  delete process.env.LUMEY_RUN_REPO_PATH;
});

describe('rollbackRun', () => {
  it('refuses to roll back a live run (cancel first)', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({ id: 'r1', taskId: 't1', status: 'RUNNING', pullRequests: [] } as never);
    await expect(rollbackRun('r1', { git: fakeGit })).rejects.toBeInstanceOf(ConflictError);
    expect(fakeGit).not.toHaveBeenCalled();
  });

  it('deletes the run branch + WIP ref and cancels an AWAITING_REVIEW run', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({ id: 'r1', taskId: 't1', status: 'AWAITING_REVIEW', pullRequests: [] } as never);
    const result = await rollbackRun('r1', { git: fakeGit });

    expect(gitCalls).toEqual([
      ['branch', '-D', 'lumey/run-r1'],
      ['update-ref', '-d', 'refs/lumey-wip/r1'],
    ]);
    expect(transitionSpy).toHaveBeenCalledWith('r1', 'CANCELLED', { summary: 'Work rolled back by a human.' });
    expect(result).toMatchObject({ branchDeleted: true, wipCleared: true, cancelled: true, remoteNote: null });
    expect(stepSpy).toHaveBeenCalled(); // the rollback is recorded in the trace
  });

  it('leaves a terminal run terminal and flags remote artifacts it will not touch', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({
      id: 'r2', taskId: 't1', status: 'SUCCEEDED',
      pullRequests: [{ id: 'pr1', url: 'https://gh/pr/9' }],
    } as never);
    const result = await rollbackRun('r2', { git: fakeGit });
    expect(transitionSpy).not.toHaveBeenCalled();
    expect(result.cancelled).toBe(false);
    expect(result.remoteNote).toContain('https://gh/pr/9');
  });

  it('treats an absent branch as a no-op, not a failure', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({ id: 'r3', taskId: 't1', status: 'FAILED', pullRequests: [] } as never);
    const noBranchGit = vi.fn(async (args: string[]) =>
      args[0] === 'branch' ? { exitCode: 1, stderr: 'branch not found' } : { exitCode: 0, stderr: '' });
    const result = await rollbackRun('r3', { git: noBranchGit as never });
    expect(result.branchDeleted).toBe(false);
    expect(result.wipCleared).toBe(true);
  });
});

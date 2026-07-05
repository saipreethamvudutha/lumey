import '../test/prismaMock';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import { processIssueEvent, issueMarker } from './githubIntake.service';

const { createTaskSpy } = vi.hoisted(() => ({ createTaskSpy: vi.fn() }));
vi.mock('./task.service', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  createTask: createTaskSpy,
}));

const ISSUE = {
  number: 42,
  title: 'Checkout crashes on empty cart',
  body: 'Steps: add nothing, press pay.',
  html_url: 'https://github.com/o/r/issues/42',
  labels: [{ name: 'bug' }, { name: 'agent' }],
};

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.task.findFirst.mockResolvedValue(null);
  prismaMock.project.findUnique.mockResolvedValue({ id: 'p1', organizationId: 'org1' } as never);
  prismaMock.projectMember.findFirst.mockResolvedValue({ userId: 'lead1' } as never);
  prismaMock.projectGitHubIntegration.findUnique.mockResolvedValue({ intakeAssignAgentId: null } as never);
  createTaskSpy.mockResolvedValue({ id: 'task1' });
});

describe('processIssueEvent', () => {
  it('imports a labeled issue as a Ready task with the marker label', async () => {
    const result = await processIssueEvent('p1', { action: 'labeled', label: { name: 'agent' }, issue: ISSUE });
    expect(result.taskId).toBe('task1');
    const [projectId, data, creatorId] = createTaskSpy.mock.calls[0];
    expect(projectId).toBe('p1');
    expect(creatorId).toBe('lead1');
    expect(data).toMatchObject({
      title: 'Checkout crashes on empty cart',
      taskType: 'BUG', // inferred from the issue's own labels
      status: 'TODO', // "Ready" on the board
    });
    expect(data.labels).toContain('agent');
    expect(data.labels).toContain(issueMarker(42));
    expect(data.description).toContain('issues/42');
  });

  it('an issue OPENED already carrying the label imports too', async () => {
    const result = await processIssueEvent('p1', { action: 'opened', issue: ISSUE });
    expect(result.taskId).toBe('task1');
  });

  it('ignores unlabeled activity and non-intake labels', async () => {
    expect((await processIssueEvent('p1', { action: 'labeled', label: { name: 'wontfix' }, issue: ISSUE })).ignored).toBeTruthy();
    expect((await processIssueEvent('p1', { action: 'opened', issue: { ...ISSUE, labels: [{ name: 'bug' }] } })).ignored).toBeTruthy();
    expect((await processIssueEvent('p1', { action: 'closed', issue: ISSUE })).ignored).toBeTruthy();
    expect(createTaskSpy).not.toHaveBeenCalled();
  });

  it('is idempotent: redelivery finds the marker and creates nothing', async () => {
    prismaMock.task.findFirst.mockResolvedValue({ id: 'existing' } as never);
    const result = await processIssueEvent('p1', { action: 'labeled', label: { name: 'agent' }, issue: ISSUE });
    expect(result).toMatchObject({ taskId: 'existing', ignored: 'already imported' });
    expect(createTaskSpy).not.toHaveBeenCalled();
  });

  it('auto-assigns the configured intake agent (scheduler dispatches from Ready)', async () => {
    prismaMock.projectGitHubIntegration.findUnique.mockResolvedValue({ intakeAssignAgentId: 'agent-9' } as never);
    const result = await processIssueEvent('p1', { action: 'labeled', label: { name: 'agent' }, issue: ISSUE });
    expect(result.assigned).toBe(true);
    expect(createTaskSpy.mock.calls[0][1]).toMatchObject({ assigneeId: 'agent-9' });
  });

  it('falls back to an org SUPER_ADMIN when the project has no senior member', async () => {
    prismaMock.projectMember.findFirst.mockResolvedValue(null);
    prismaMock.user.findFirst.mockResolvedValue({ id: 'admin1' } as never);
    await processIssueEvent('p1', { action: 'labeled', label: { name: 'agent' }, issue: ISSUE });
    expect(createTaskSpy.mock.calls[0][2]).toBe('admin1');
  });
});

import './../test/prismaMock';

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prismaMock } from '../test/prismaMock';

vi.mock('./activity.service', () => ({
  __esModule: true,
  logActivity: vi.fn().mockResolvedValue(undefined),
}));

import { parsePlan, commitParsedPlan, type ParsedPlan } from './projectIngestion.service';
import { ValidationError } from '../utils/errors';

/**
 * Milestone ingestion — the `## Milestone: <title> (YYYY-MM-DD)` declaration
 * + `**Milestone:** <title>` task association, through both the pure parser
 * and the atomic committer. There were no tests for this service before;
 * these anchor the milestone grammar + commit wiring end to end.
 */
describe('parsePlan — milestones', () => {
  it('declares a milestone from `## Milestone: <title> (date)` with a blockquote description', () => {
    const plan = parsePlan(
      [
        '# Project: Demo',
        '## Milestone: Public Beta (2026-06-01)',
        '> Live for the pilot cohort.',
      ].join('\n'),
    );
    expect(plan.milestones).toHaveLength(1);
    expect(plan.milestones[0]).toMatchObject({
      title: 'Public Beta',
      date: '2026-06-01',
      description: 'Live for the pilot cohort.',
    });
    expect(plan.milestones[0].hash).toBeTruthy();
  });

  it('associates a task to a milestone via the `**Milestone:**` tag', () => {
    const plan = parsePlan(
      [
        '## Milestone: GA (2026-09-01)',
        '## Epic: Launch',
        '#### Task: Ship it',
        '**Milestone:** GA',
      ].join('\n'),
    );
    const task = plan.epics.find((e) => e.title === 'Launch')!.backlogTasks[0];
    expect(task.milestoneName).toBe('GA');
    // No "referenced but not declared" warning — it IS declared.
    expect(plan.warnings.some((w) => w.includes('referenced by a task'))).toBe(false);
  });

  it('parses a Milestone column in a task table', () => {
    const plan = parsePlan(
      [
        '## Milestone: Cutover (2026-07-15)',
        '## Epic: Migration',
        '| Task | Milestone |',
        '| --- | --- |',
        '| Flip DNS | Cutover |',
      ].join('\n'),
    );
    expect(plan.epics[0].backlogTasks[0].milestoneName).toBe('Cutover');
  });

  it('warns when a task references a milestone the plan does not declare', () => {
    const plan = parsePlan(
      [
        '## Epic: Work',
        '#### Task: Do thing',
        '**Milestone:** Nonexistent',
      ].join('\n'),
    );
    expect(plan.epics[0].backlogTasks[0].milestoneName).toBe('Nonexistent');
    expect(plan.warnings.some((w) => w.includes('Nonexistent') && w.includes('referenced by a task'))).toBe(true);
  });

  it('deduplicates a repeated milestone declaration with a warning', () => {
    const plan = parsePlan(
      [
        '## Milestone: Beta (2026-06-01)',
        '## Milestone: Beta (2026-06-01)',
      ].join('\n'),
    );
    expect(plan.milestones).toHaveLength(1);
    expect(plan.warnings.some((w) => w.toLowerCase().includes('duplicate milestone'))).toBe(true);
  });

  it('throws on a milestone heading with no date', () => {
    expect(() => parsePlan('## Milestone: No Date Here')).toThrow(ValidationError);
  });

  it('throws on a milestone with an impossible calendar date', () => {
    expect(() => parsePlan('## Milestone: Bad (2026-02-30)')).toThrow(ValidationError);
  });

  it('does not mistake a milestone heading for an epic, and vice versa', () => {
    const plan = parsePlan(
      [
        '## Milestone: M1 (2026-06-01)',
        '## Epic: E1',
      ].join('\n'),
    );
    expect(plan.milestones.map((m) => m.title)).toEqual(['M1']);
    expect(plan.epics.map((e) => e.title)).toEqual(['E1']);
  });

  it('plans without milestones still return an empty milestones array', () => {
    const plan = parsePlan('## Epic: Only\n#### Task: A');
    expect(plan.milestones).toEqual([]);
  });
});

// ─── Commit: milestone creation + task association ───────────────────────────
describe('commitParsedPlan — milestones', () => {
  const emptyPlan = (over: Partial<ParsedPlan> = {}): ParsedPlan => ({
    projectName: null,
    projectDescription: null,
    epics: [],
    milestones: [],
    rootBacklogTasks: [],
    warnings: [],
    ...over,
  });

  beforeEach(() => {
    // Transaction + advisory-lock passthrough (deep mock doesn't run callbacks).
    (prismaMock.$transaction as any).mockImplementation(async (fn: any) => fn(prismaMock));
    (prismaMock.$executeRaw as any).mockResolvedValue(1);
    prismaMock.project.findUnique.mockResolvedValue({
      id: 'p1', slug: 'proj', name: 'P', description: null, taskCounter: 0,
    } as any);
    prismaMock.projectMember.findUnique.mockResolvedValue({ userId: 'u1', projectId: 'p1' } as any);
    prismaMock.projectMember.findMany.mockResolvedValue([] as any);
    prismaMock.epic.findMany.mockResolvedValue([] as any);
    prismaMock.sprint.findMany.mockResolvedValue([] as any);
    prismaMock.task.findMany.mockResolvedValue([] as any);
    prismaMock.milestone.findMany.mockResolvedValue([] as any);
    prismaMock.sprint.aggregate.mockResolvedValue({ _max: { number: 0 } } as any);
    prismaMock.milestone.create.mockImplementation((async (args: any) => ({
      id: 'm-new', title: args.data.title,
    })) as any);
    prismaMock.task.create.mockResolvedValue({ id: 't-new' } as any);
    prismaMock.project.update.mockResolvedValue({} as any);
  });

  it('creates a milestone and links a task that references it by title', async () => {
    const plan = emptyPlan({
      milestones: [{ hash: 'h1', title: 'Public Beta', description: 'Pilot', date: '2026-06-01' }],
      rootBacklogTasks: [{
        hash: 't1', title: 'Ship', description: null, priority: 'P1', storyPoints: null,
        taskType: 'FEATURE', assigneeName: null, dueDate: null, labels: [],
        acceptanceCriteria: [], subtasks: [], milestoneName: 'Public Beta',
      }],
    });

    const report = await commitParsedPlan('p1', plan, 'u1');

    expect(report.created.milestones).toBe(1);
    const msArgs = prismaMock.milestone.create.mock.calls[0]?.[0] as any;
    expect(msArgs.data).toMatchObject({ projectId: 'p1', title: 'Public Beta' });
    expect(msArgs.data.date).toBeInstanceOf(Date);
    // Task wired to the just-created milestone id.
    const taskArgs = prismaMock.task.create.mock.calls[0]?.[0] as any;
    expect(taskArgs.data.milestoneId).toBe('m-new');
  });

  it('skips a milestone that already exists (idempotent re-import) but still resolves task links to it', async () => {
    prismaMock.milestone.findMany.mockResolvedValue([{ id: 'm-existing', title: 'GA' }] as any);
    // Derive the declared milestone through the real parser so its hash is
    // hashNode('milestone','GA') — the exact key the committer computes for
    // the existing row, so dedup actually hits (a hand-picked hash wouldn't).
    const declaredGA = parsePlan('## Milestone: GA (2026-09-01)').milestones[0];
    const plan = emptyPlan({
      milestones: [declaredGA],
      rootBacklogTasks: [{
        hash: 't1', title: 'Cut release', description: null, priority: 'P0', storyPoints: null,
        taskType: 'CHORE', assigneeName: null, dueDate: null, labels: [],
        acceptanceCriteria: [], subtasks: [], milestoneName: 'GA',
      }],
    });

    const report = await commitParsedPlan('p1', plan, 'u1');

    expect(report.created.milestones).toBe(0);
    expect(report.skippedExisting.milestones).toBe(1);
    expect(prismaMock.milestone.create).not.toHaveBeenCalled();
    const taskArgs = prismaMock.task.create.mock.calls[0]?.[0] as any;
    expect(taskArgs.data.milestoneId).toBe('m-existing'); // resolved against the existing row
  });

  it('leaves a task unmilestoned + warns when its reference resolves to nothing', async () => {
    const plan = emptyPlan({
      rootBacklogTasks: [{
        hash: 't1', title: 'Orphan', description: null, priority: 'P2', storyPoints: null,
        taskType: 'FEATURE', assigneeName: null, dueDate: null, labels: [],
        acceptanceCriteria: [], subtasks: [], milestoneName: 'Ghost',
      }],
    });

    const report = await commitParsedPlan('p1', plan, 'u1');

    const taskArgs = prismaMock.task.create.mock.calls[0]?.[0] as any;
    expect(taskArgs.data.milestoneId).toBeNull();
    expect(report.warnings.some((w) => w.includes('Ghost') && w.includes('unmilestoned'))).toBe(true);
  });
});

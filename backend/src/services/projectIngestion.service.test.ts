import './../test/prismaMock';

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prismaMock } from '../test/prismaMock';

vi.mock('./activity.service', () => ({
  __esModule: true,
  logActivity: vi.fn().mockResolvedValue(undefined),
}));

import { parsePlan, parseCsvPlan, commitParsedPlan, type ParsedPlan } from './projectIngestion.service';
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

// ─── CSV parser ──────────────────────────────────────────────────────────────
describe('parseCsvPlan', () => {
  it('groups rows into epics/sprints and maps task fields', () => {
    const csv = [
      'Epic,Sprint,Sprint Start,Sprint End,Title,Type,Priority,Points,Assignee,Labels,Acceptance Criteria',
      'Backend,Sprint 1,2026-06-01,2026-06-14,Define data model,CHORE,P1,M,Riley,"schema; infra","Reviewed; Migration drafted"',
      'Backend,Sprint 1,2026-06-01,2026-06-14,Service endpoints,FEATURE,P0,5,,,',
    ].join('\n');
    const plan = parseCsvPlan(csv);

    expect(plan.epics).toHaveLength(1);
    const epic = plan.epics[0];
    expect(epic.title).toBe('Backend');
    expect(epic.sprints).toHaveLength(1);
    const sprint = epic.sprints[0];
    expect(sprint).toMatchObject({ name: 'Sprint 1', startDate: '2026-06-01', endDate: '2026-06-14' });
    expect(sprint.tasks).toHaveLength(2);

    const t1 = sprint.tasks[0];
    expect(t1).toMatchObject({ title: 'Define data model', taskType: 'CHORE', priority: 'P1', storyPoints: 5, assigneeName: 'Riley' });
    expect(t1.labels).toEqual(['schema', 'infra']);
    expect(t1.acceptanceCriteria.map((c) => c.text)).toEqual(['Reviewed', 'Migration drafted']);
    // Defaults on the sparse second row.
    expect(sprint.tasks[1]).toMatchObject({ taskType: 'FEATURE', priority: 'P0', storyPoints: 5 });
  });

  it('declares a milestone from a dated column and links the task to it', () => {
    const csv = [
      'Title,Milestone,Milestone Date',
      'Ship beta,Public Beta,2026-06-01',
    ].join('\n');
    const plan = parseCsvPlan(csv);
    expect(plan.milestones).toEqual([
      expect.objectContaining({ title: 'Public Beta', date: '2026-06-01' }),
    ]);
    expect(plan.rootBacklogTasks[0].milestoneName).toBe('Public Beta');
  });

  it('keeps a milestone reference (no date) but warns it is not declared here', () => {
    const plan = parseCsvPlan('Title,Milestone\nDo thing,GA');
    expect(plan.milestones).toEqual([]);
    expect(plan.rootBacklogTasks[0].milestoneName).toBe('GA');
    expect(plan.warnings.some((w) => w.includes('GA') && w.includes('referenced by a task'))).toBe(true);
  });

  it('moves a task to the backlog when its sprint lacks valid dates (+ warns)', () => {
    const plan = parseCsvPlan('Epic,Sprint,Title\nApp,Sprint X,Do it');
    expect(plan.epics[0].sprints).toHaveLength(0);
    expect(plan.epics[0].backlogTasks).toHaveLength(1);
    expect(plan.warnings.some((w) => w.includes('Sprint X') && w.toLowerCase().includes('valid'))).toBe(true);
  });

  it('reuses a sprint named across multiple rows (one sprint, many tasks)', () => {
    const csv = [
      'Epic,Sprint,Start,End,Title',
      'E,S1,2026-06-01,2026-06-14,A',
      'E,S1,2026-06-01,2026-06-14,B',
    ].join('\n');
    const plan = parseCsvPlan(csv);
    expect(plan.epics[0].sprints).toHaveLength(1);
    expect(plan.epics[0].sprints[0].tasks.map((t) => t.title)).toEqual(['A', 'B']);
  });

  it('puts task with no epic/sprint into root backlog', () => {
    const plan = parseCsvPlan('Title\nLoose task');
    expect(plan.rootBacklogTasks.map((t) => t.title)).toEqual(['Loose task']);
    expect(plan.epics).toEqual([]);
  });

  it('throws when there is no title column', () => {
    expect(() => parseCsvPlan('Epic,Priority\nBackend,P0')).toThrow(ValidationError);
  });

  it('skips a row with an empty title (+ warns) and dedups within a scope', () => {
    const plan = parseCsvPlan('Title\n\nSame\nSame');
    // one blank row skipped, and the duplicate "Same" skipped.
    expect(plan.rootBacklogTasks.map((t) => t.title)).toEqual(['Same']);
    expect(plan.warnings.some((w) => w.toLowerCase().includes('duplicate'))).toBe(true);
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

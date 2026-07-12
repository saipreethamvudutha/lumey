import { describe, it, expect, vi } from 'vitest';
import { createCreateTaskTool, DEFAULT_MAX_TASKS_PER_RUN, CREATE_TASK_TOOL } from './createTask';
import type { ToolContext } from './types';

/**
 * `create_task` is decoupled from the DB via an injected `fileTask` — so these
 * tests exercise the tool's contract (schema, mutates, per-run cap, error
 * surfacing) without a database. The handler ignores the sandbox, so a bare ctx
 * is fine.
 */
const ctx = {} as ToolContext;
const ok = () => Promise.resolve({ ref: 'PROJ-42', title: 'Fix the leak' });

describe('createCreateTaskTool — contract', () => {
  it('advertises a write tool (autonomy gate excludes it in SUGGEST)', () => {
    const tool = createCreateTaskTool({ fileTask: ok });
    expect(tool.name).toBe(CREATE_TASK_TOOL);
    expect(tool.mutates).toBe(true);
  });

  it('validates args: title required, 200-char cap, taskType enum', () => {
    const { schema } = createCreateTaskTool({ fileTask: ok });
    expect(schema.safeParse({ title: 'x' }).success).toBe(true);
    expect(schema.safeParse({ title: '' }).success).toBe(false);
    expect(schema.safeParse({ title: 'a'.repeat(201) }).success).toBe(false);
    expect(schema.safeParse({ title: 'x', taskType: 'BUG' }).success).toBe(true);
    expect(schema.safeParse({ title: 'x', taskType: 'NONSENSE' }).success).toBe(false);
  });
});

describe('createCreateTaskTool — filing', () => {
  it('files via the injected callback and reports the ref back to the model', async () => {
    const fileTask = vi.fn(ok);
    const tool = createCreateTaskTool({ fileTask });
    const out = await tool.handler({ title: 'Fix the leak', taskType: 'BUG' }, ctx);
    expect(fileTask).toHaveBeenCalledWith({ title: 'Fix the leak', taskType: 'BUG' });
    expect(out.content).toContain('PROJ-42');
    expect(out.content).toContain('BACKLOG');
    expect(out.content).toMatch(/NOT working it now/i);
    expect(out.data).toEqual({ ref: 'PROJ-42', title: 'Fix the leak' });
  });

  it('surfaces a filing failure as content (never throws) and does NOT consume the cap', async () => {
    const fileTask = vi.fn(() => Promise.reject(new Error('parent gone')));
    const tool = createCreateTaskTool({ fileTask, maxPerRun: 1 });
    const fail = await tool.handler({ title: 'x' }, ctx);
    expect(fail.content).toMatch(/Could not file/i);
    expect(fail.content).toContain('parent gone');
    // A failed attempt must not burn the one allowed filing.
    (fileTask as ReturnType<typeof vi.fn>).mockImplementation(ok);
    const good = await tool.handler({ title: 'x' }, ctx);
    expect(good.content).toContain('PROJ-42');
  });
});

describe('createCreateTaskTool — per-run cap', () => {
  it('refuses past maxPerRun and stops calling the filer (anti-spam)', async () => {
    const fileTask = vi.fn(ok);
    const tool = createCreateTaskTool({ fileTask, maxPerRun: 2 });
    expect((await tool.handler({ title: 'a' }, ctx)).content).toContain('PROJ-42');
    expect((await tool.handler({ title: 'b' }, ctx)).content).toContain('PROJ-42');
    const refused = await tool.handler({ title: 'c' }, ctx);
    expect(refused.content).toMatch(/Refused/i);
    expect(refused.content).toContain('2'); // the cap
    expect(fileTask).toHaveBeenCalledTimes(2); // 3rd never reached the DB
  });

  it('defaults the cap to DEFAULT_MAX_TASKS_PER_RUN when unspecified', async () => {
    const fileTask = vi.fn(ok);
    const tool = createCreateTaskTool({ fileTask });
    for (let i = 0; i < DEFAULT_MAX_TASKS_PER_RUN; i++) {
      // eslint-disable-next-line no-await-in-loop
      expect((await tool.handler({ title: `t${i}` }, ctx)).content).toContain('PROJ-42');
    }
    expect((await tool.handler({ title: 'over' }, ctx)).content).toMatch(/Refused/i);
    expect(fileTask).toHaveBeenCalledTimes(DEFAULT_MAX_TASKS_PER_RUN);
  });

  it('remaining-count in the success message counts down', async () => {
    const tool = createCreateTaskTool({ fileTask: ok, maxPerRun: 3 });
    expect((await tool.handler({ title: 'a' }, ctx)).content).toMatch(/2 more filings/);
    expect((await tool.handler({ title: 'b' }, ctx)).content).toMatch(/1 more filing\b/);
  });
});

describe('createCreateTaskTool — durable quota (resume-safe)', () => {
  it('seeds the counter from initialFiled so a resumed run cannot re-file the whole cap', async () => {
    // Simulates resume: 2 already filed on this run (persisted), cap 2 → refuse.
    const fileTask = vi.fn(ok);
    const tool = createCreateTaskTool({ fileTask, maxPerRun: 2, initialFiled: 2 });
    const out = await tool.handler({ title: 'after-resume' }, ctx);
    expect(out.content).toMatch(/Refused/i);
    expect(fileTask).not.toHaveBeenCalled();
  });

  it('seeds a partial count: initialFiled = cap-1 allows exactly one more, then refuses', async () => {
    const fileTask = vi.fn(ok);
    const tool = createCreateTaskTool({ fileTask, maxPerRun: 3, initialFiled: 2 });
    expect((await tool.handler({ title: 'one-more' }, ctx)).content).toContain('PROJ-42');
    expect((await tool.handler({ title: 'over' }, ctx)).content).toMatch(/Refused/i);
    expect(fileTask).toHaveBeenCalledTimes(1);
  });

  it('treats a negative/absent initialFiled as zero (fresh run)', async () => {
    const tool = createCreateTaskTool({ fileTask: ok, maxPerRun: 1, initialFiled: -5 });
    expect((await tool.handler({ title: 'a' }, ctx)).content).toContain('PROJ-42');
    expect((await tool.handler({ title: 'b' }, ctx)).content).toMatch(/Refused/i);
  });
});

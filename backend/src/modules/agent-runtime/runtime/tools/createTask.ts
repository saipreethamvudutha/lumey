/**
 * `create_task` — lets an agent FILE follow-up work it discovers mid-run instead
 * of burying it in prose. A run that refactors a module and notices a latent bug
 * shouldn't fix it (out of scope) nor forget it (lost in the handoff) — it files
 * a task, and a human triages it later.
 *
 * Guardrails make this safe by construction:
 *   - **BACKLOG only, human-triaged, internal until promoted.** The filed task
 *     is inert until a person picks it up; the agent never works it in this run.
 *     Provenance + visibility are the injected filer's job (creator = the agent
 *     user, a SPAWNED_FROM link to the current task, an `agent-filed` label, and
 *     `clientVisible: false` so an un-triaged proposal never surfaces on the
 *     client board — even off a client-visible parent). A human promotes it by
 *     editing the task's visibility.
 *   - **Per-run cap.** At most `maxPerRun` filings per run (env
 *     `LUMEY_AGENT_CREATE_TASK_MAX`, default 5). Past it the tool refuses and
 *     tells the model to summarise the rest in its handoff — a runaway loop
 *     can't spam the backlog.
 *   - **Autonomy-gated for free.** It's a write tool (`mutates`), so the autonomy
 *     gate excludes it in SUGGEST (read-only); it's available from DRAFT up. No
 *     special-casing needed.
 *
 * Decoupled like git_commit/open_pr: the tool holds no DB/service import — the
 * actual create is an injected `fileTask` callback wired by the adapter, keeping
 * the runtime behind the RuntimeAdapter firewall.
 */
import { z } from 'zod';
import type { ToolDefinition, ToolOutput } from './types';

export const CREATE_TASK_TOOL = 'create_task';
export const DEFAULT_MAX_TASKS_PER_RUN = 5;

const createTaskArgs = z.object({
  title: z.string().min(1, 'title is required').max(200),
  description: z.string().max(10_000).optional(),
  taskType: z.enum(['FEATURE', 'BUG', 'CHORE', 'SPIKE']).optional(),
});
export type CreateTaskArgs = z.infer<typeof createTaskArgs>;

export interface CreateTaskToolOptions {
  /** Perform the actual filing (adapter-injected). Returns a human-readable ref. */
  readonly fileTask: (input: CreateTaskArgs) => Promise<{ ref: string; title: string }>;
  /** Max filings per run. Default {@link DEFAULT_MAX_TASKS_PER_RUN}. */
  readonly maxPerRun?: number;
  /**
   * Durable count of filings already made on this run, read from the run row at
   * (re)dispatch. Seeds the in-memory counter so the per-run cap SURVIVES a
   * pause/resume/restart — without this the counter reset to 0 on every resume
   * and a runaway loop could file `maxPerRun` again each cycle. The adapter's
   * `fileTask` persists each success so the next dispatch reseeds correctly.
   */
  readonly initialFiled?: number;
}

export function createCreateTaskTool(opts: CreateTaskToolOptions): ToolDefinition<CreateTaskArgs> {
  const cap = opts.maxPerRun ?? DEFAULT_MAX_TASKS_PER_RUN;
  // Seed from the durable per-run count (resume-safe); in-memory increments keep
  // enforcement correct within a batch of tool calls (which run sequentially).
  let filed = Math.max(0, opts.initialFiled ?? 0);

  return {
    name: CREATE_TASK_TOOL,
    description:
      'File a NEW follow-up task for work you discovered while doing the current task but should NOT do now — an out-of-scope bug, a missing test, a needed refactor. It lands in this project\'s BACKLOG for a human to triage; you do NOT work it in this run. Do not use it to restate the current task or to split the current task into pieces you should just do. Give a clear, self-contained title (a stranger must be able to act on it).',
    schema: createTaskArgs,
    mutates: true,
    async handler(args): Promise<ToolOutput> {
      if (filed >= cap) {
        return {
          content: `Refused: you have already filed ${cap} follow-up task${cap === 1 ? '' : 's'} this run (the per-run cap). Put any further follow-ups in your handoff summary for a human to file instead of calling create_task again.`,
        };
      }
      try {
        const { ref, title } = await opts.fileTask(args);
        filed += 1;
        return {
          content: `Filed follow-up task ${ref}: "${title}" — it is in BACKLOG for a human to triage. You are NOT working it now; continue the current task. (${cap - filed} more filing${cap - filed === 1 ? '' : 's'} allowed this run.)`,
          data: { ref, title },
        };
      } catch (err) {
        return {
          content: `Could not file the follow-up task: ${err instanceof Error ? err.message : String(err)}. Mention it in your handoff instead.`,
        };
      }
    },
  };
}

/**
 * `delegate` — multi-agent via the tool seam (orchestrator-worker / hub-and-spoke).
 * The lead agent calls this to hand a focused sub-objective to a *worker*: a
 * fresh LoopController with its OWN isolated context (just the objective — no
 * inherited transcript, which is what avoids the "context pollution" that wrecks
 * flat-context multi-agent), a tool subset, the SHARED sandbox (workers
 * coordinate through the filesystem), and a small budget. The worker's summary
 * is returned to the lead.
 *
 * Guardrails against runaway fanout (multi-agent's biggest failure mode):
 *   - **Depth-1** — workers get NO `delegate` tool, so a worker can't spawn
 *     workers. No recursion, ever.
 *   - **No finalize tools** — only the lead opens a PR / requests review.
 *   - **Total cap** — a run may spawn at most `maxTotal` sub-agents cumulatively
 *     (env `LUMEY_DELEGATE_MAX_TOTAL`). Past it, `delegate` returns a refusal as
 *     data (the lead keeps going, it just can't fan out more) — never a crash.
 *   - **Concurrency cap** — at most `maxConcurrent` sub-agents run at once (env
 *     `LUMEY_DELEGATE_MAX_CONCURRENT`); a batched burst of delegate calls waits
 *     for a slot instead of launching an unbounded number of loops in parallel.
 * The caps are per-run (held in this tool instance's closure — one is built per
 * run) and deterministic. Delegation is expensive (a whole extra loop), so it's
 * opt-in and bounded on every axis.
 */
import { z } from 'zod';
import { DELEGATE_TOOL, LoopController, type LoopBudget } from '../loop/loopController';
import { InMemoryRecorder } from '../loop/inMemoryRecorder';
import { ContextEngine, budgetFor } from '../context/contextEngine';
import { estimateToolTokens } from '../context/tokens';
import type { ModelClient } from '../model/types';
import { UNTRUSTED_CONTENT_RULES } from '../security/untrustedContent';
import type { ToolRunner } from './toolRunner';
import type { ModelTool, ToolContext, ToolDefinition, ToolOutput } from './types';

/** Default cumulative sub-agents per run when unset. */
const DEFAULT_MAX_TOTAL = 16;
/** Default simultaneous sub-agents per run when unset. */
const DEFAULT_MAX_CONCURRENT = 3;

function intFromEnv(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const n = Number(env[key]);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

function buildSubAgentPrompt(objective: string, tools: readonly ModelTool[]): string {
  const toolLines = tools.map((t) => `- ${t.name}: ${t.description}`).join('\n') || '- (no tools available)';
  return [
    'You are a sub-agent: a lead agent delegated you one focused objective. Complete ONLY this objective in the shared workspace, then stop and report — concisely — what you did and what you found. You are not the lead; do not open PRs or request review.',
    '',
    '## Objective',
    objective,
    '',
    '## Tools',
    toolLines,
    '',
    '## Rules',
    '- Stay inside the workspace; make the smallest change that meets the objective.',
    '- Read before you edit; prefer reporting findings over sweeping changes.',
    '- When the objective is met, stop and summarize your result for the lead agent.',
    ...UNTRUSTED_CONTENT_RULES,
  ].join('\n');
}

export interface DelegateOptions {
  /** The model the worker runs on (same as the lead, by default). */
  readonly model: ModelClient;
  /** Build a FRESH tool set per worker — must NOT include `delegate` (no recursion). */
  readonly makeSubTools: () => ToolRunner;
  /** Worker budget — kept small; delegation is for *focused* subtasks. */
  readonly budget?: LoopBudget;
  /** Cumulative sub-agents this run may spawn. Default env / {@link DEFAULT_MAX_TOTAL}. */
  readonly maxTotal?: number;
  /** Simultaneous sub-agents. Default env / {@link DEFAULT_MAX_CONCURRENT}. */
  readonly maxConcurrent?: number;
  /** Env source for the caps (injectable for tests). */
  readonly env?: NodeJS.ProcessEnv;
}

export function createDelegateTool(opts: DelegateOptions): ToolDefinition<{ objective: string }> {
  const budget = opts.budget ?? { maxSteps: 8, maxTokens: 60_000 };
  const env = opts.env ?? process.env;
  const maxTotal = opts.maxTotal ?? intFromEnv(env, 'LUMEY_DELEGATE_MAX_TOTAL', DEFAULT_MAX_TOTAL);
  const maxConcurrent = opts.maxConcurrent ?? intFromEnv(env, 'LUMEY_DELEGATE_MAX_CONCURRENT', DEFAULT_MAX_CONCURRENT);

  // Per-run fanout state (this tool instance is built once per run).
  let spawned = 0; // cumulative — the hard explosion guard
  let active = 0; // in-flight — the concurrency guard
  const waiters: Array<() => void> = [];
  const acquireSlot = async (): Promise<void> => {
    if (active < maxConcurrent) { active += 1; return; }
    await new Promise<void>((resolve) => waiters.push(resolve));
    active += 1;
  };
  const releaseSlot = (): void => {
    active -= 1;
    waiters.shift()?.();
  };

  return {
    name: DELEGATE_TOOL,
    description:
      'Delegate a single, separable sub-objective to a sub-agent that works in the same workspace and reports back (e.g. "investigate how auth is wired", "add unit tests for module X"). Use for work that is genuinely independent; it costs an extra agent loop.',
    mutates: true,
    schema: z.object({ objective: z.string().describe('One self-contained objective for the sub-agent.') }),
    async handler({ objective }, { sandbox, signal }: ToolContext): Promise<ToolOutput> {
      // Hard cap: the run has already spawned its allotment of sub-agents.
      // Refuse as DATA so the lead adapts (does the work itself) rather than crashing.
      if (spawned >= maxTotal) {
        return {
          content: `delegate refused: this run has reached its sub-agent limit (${maxTotal}). Do the remaining work directly instead of delegating.`,
          data: { refused: true, reason: 'max-total-subagents', maxTotal, spawned },
        };
      }
      spawned += 1;
      // Concurrency cap: a batched burst waits here for a free slot instead of
      // launching an unbounded number of loops at once.
      await acquireSlot();
      try {
        const tools = opts.makeSubTools();
        const context = new ContextEngine(buildSubAgentPrompt(objective, tools.list()), {
          ...budgetFor(opts.model.limits),
          overheadTokens: estimateToolTokens(tools.list()),
        });
        const recorder = new InMemoryRecorder();
        const loop = new LoopController({ model: opts.model, tools, context, sandbox, recorder, budget, signal });
        const outcome = await loop.run();
        return {
          content: `Sub-agent (${outcome.status}, ${outcome.turns} turn(s)) for "${objective}":\n${outcome.summary ?? '(no summary)'}`,
          data: { status: outcome.status, turns: outcome.turns, steps: recorder.steps.length, tokens: outcome.tokensUsed, cachedTokens: outcome.cachedTokens ?? 0 },
        };
      } finally {
        releaseSlot();
      }
    },
  };
}

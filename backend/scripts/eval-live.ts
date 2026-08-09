/**
 * Live-model quality eval — `npm run eval:live`.
 *
 * Phase 0 of the hardening programme
 * ([docs/planning/HARDENING-PROGRAMME.md](../../docs/planning/HARDENING-PROGRAMME.md)).
 * The scripted suite (`eval-runtime.ts`) proves the RUNTIME works. This proves
 * — or fails to prove — that the AGENT is good, which is a different question
 * and the one we could not previously answer.
 *
 * Same production loop as a real run (LoopController + ToolRunner +
 * WorktreeSandbox + ContextEngine + the real Outcomes grader). Only two things
 * differ from `eval-runtime.ts`: the model is live, and the outcome is SCORED
 * rather than asserted, because a live model is non-deterministic and a boolean
 * would be noise.
 *
 * ── How a case is judged ────────────────────────────────────────────────────
 *
 * **Objective checks first.** Every case carries `verify` commands that RUN in
 * the finished workspace. Exit 0 is ground truth: the code either behaves or it
 * does not. These are deterministic, free, and cannot be talked out of a
 * verdict.
 *
 * **The judge is secondary**, for what isn't mechanically checkable, and it is
 * deliberately a DIFFERENT model from the one under test (`LUMEY_EVAL_JUDGE_MODEL`).
 * A model grading its own work is a mirror, not a measurement — and it fails in
 * the flattering direction. It runs through the production `modelGrader`, so the
 * eval exercises the same grading path a real run does.
 *
 * A case that passes its objective checks but fails the judge is interesting and
 * worth reading. The reverse — judge says PASS, the code does not run — is the
 * result this design exists to catch.
 *
 * ── Cost ────────────────────────────────────────────────────────────────────
 *
 * This spends real tokens. Costs are priced from `LUMEY_MODEL_PRICING` and
 * reported as `unpriced` when the table has no entry — never as $0, which would
 * be a lie (see modelPricing.ts).
 *
 *   npm run eval:live                    # default model from env
 *   LUMEY_EVAL_MODELS=a,b npm run eval:live
 */
import 'dotenv/config';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { RunStatus, type RunStepType } from '@prisma/client';
import {
  LoopController,
  type RunRecorder,
  type RunUsage,
} from '../src/modules/agent-runtime/runtime/loop/loopController';
import { ContextEngine } from '../src/modules/agent-runtime/runtime/context/contextEngine';
import { buildSystemPrompt } from '../src/modules/agent-runtime/runtime/context/systemPrompt';
import { ToolRunner } from '../src/modules/agent-runtime/runtime/tools/toolRunner';
import { defaultTools } from '../src/modules/agent-runtime/runtime/tools/builtins';
import { askHumanTool } from '../src/modules/agent-runtime/runtime/tools/askHuman';
import { WorktreeSandbox } from '../src/modules/agent-runtime/runtime/sandbox/worktreeSandbox';
import { buildClientForTarget } from '../src/modules/agent-runtime/runtime/model/factory';
import { estimateCostUsdMicros } from '../src/modules/agent-runtime/runtime/model/modelPricing';
import { modelGrader } from '../src/modules/agent-runtime/adapters/native';
import type { ModelClient } from '../src/modules/agent-runtime/runtime/model/types';
import type { RunContext } from '../src/modules/agent-runtime/runtimeAdapter';
import type { Sandbox } from '../src/modules/agent-runtime/runtime/sandbox/sandbox';
import { LIVE_CASES, type LiveCase } from './eval/cases';

// ── recording ───────────────────────────────────────────────────────────────

class LiveRecorder implements RunRecorder {
  readonly steps: { type: RunStepType; title: string; detail?: string }[] = [];
  readonly transitions: { to: RunStatus; summary?: string }[] = [];
  inputTokens = 0;
  outputTokens = 0;
  totalTokens = 0;
  async step(input: { type: RunStepType; title: string; detail?: string }) {
    this.steps.push(input);
  }
  async transition(to: RunStatus, opts?: { summary?: string; error?: string }) {
    this.transitions.push({ to, summary: opts?.summary ?? opts?.error });
  }
  async usage(u: RunUsage) {
    this.inputTokens = u.inputTokens;
    this.outputTokens = u.outputTokens;
    this.totalTokens = u.totalTokens;
  }
}

/**
 * Why a case ended. "Did it pass" is not enough to act on — a run that ran out
 * of steps needs a different fix from one that was confidently wrong, and
 * lumping them together is how an eval stops being useful.
 */
type FailureMode =
  | 'completed'        // finished and asked for review
  | 'refused'          // parked for a human — correct for an under-specified task
  | 'step-ceiling'     // hit the budget mid-work
  | 'error'            // the agent ran and the run failed
  | 'not-run';         // the run never happened (rate limit, auth, endpoint down)

/**
 * Did the agent actually get a turn?
 *
 * A rate-limited run spends zero tokens and returns in ~1s. Scoring that as
 * "the agent failed the case" is not a small inaccuracy — it silently converts
 * an infrastructure outage into a quality measurement, and the resulting
 * baseline is worse than no baseline because it looks credible.
 *
 * So a case only counts toward the score if the model produced something. The
 * rest are reported as `not-run` and EXCLUDED, and if too many are excluded the
 * eval refuses to publish a scorecard at all.
 */
function didRun(r: { inputTokens: number; outputTokens: number }): boolean {
  return r.inputTokens > 0 || r.outputTokens > 0;
}

/** Endpoint problems, not agent problems. */
const INFRA_ERROR = /rate limit|429|quota|unauthor|forbidden|api key|timeout|ECONN|ENOTFOUND|socket hang up|503|502/i;

/**
 * Was this case's result decided by the agent, or by the endpoint?
 *
 * The rule is asymmetric on purpose. If the objective checks PASSED, the agent
 * demonstrably did the work and a later rate limit is irrelevant — score it. If
 * they FAILED and the run was cut short by infrastructure, we have no evidence
 * either way, and recording it as an agent failure would quietly convert an
 * outage into a quality measurement.
 *
 * Token count alone is not enough: a run can burn one turn, get 429'd, and
 * report ~1,200 tokens of prompt while never attempting the task.
 */
function decidedByInfrastructure(opts: { objectivePassed: boolean; note: string; status: RunStatus | undefined }): boolean {
  if (opts.objectivePassed) return false;
  return opts.status === RunStatus.FAILED && INFRA_ERROR.test(opts.note);
}

export interface CaseResult {
  readonly id: string;
  readonly kind: LiveCase['kind'];
  readonly model: string;
  readonly objective: { name: string; passed: boolean; detail?: string }[];
  readonly objectivePassed: boolean;
  readonly judge: 'PASS' | 'FAIL' | 'not graded' | 'skipped';
  readonly judgeReason: string;
  readonly failureMode: FailureMode;
  /** Final transition summary/error — the "why" behind failureMode. */
  readonly finalNote: string;
  readonly turns: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsdMicros: number | null;
  readonly wallMs: number;
}

// ── running one case ────────────────────────────────────────────────────────

const asked = (steps: { title: string }[]) => steps.some((s) => s.title === 'ask_human');

function classify(status: RunStatus | undefined, steps: { title: string }[]): FailureMode {
  // The eval supplies no human, so a clarification ends the run as CANCELLED.
  // Judge it by what the agent DID — it stopped and asked — not by the status
  // that our own lack of an answerer produced.
  if (asked(steps)) return 'refused';
  if (status === RunStatus.AWAITING_INPUT) return 'refused';
  if (status === RunStatus.FAILED) return 'error';
  if (steps.some((s) => /step ceiling|budget/i.test(s.title))) return 'step-ceiling';
  return 'completed';
}

async function runLiveCase(c: LiveCase, model: ModelClient, judge: ModelClient | null): Promise<CaseResult> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `lumey-eval-${c.id}-`));
  const sandbox: Sandbox = WorktreeSandbox.forDir(dir, { owned: true });
  const started = Date.now();
  try {
    for (const [p, content] of Object.entries(c.seedFiles)) await sandbox.writeFile(p, content);

    const ctx: RunContext = {
      runId: `eval-${c.id}`,
      taskId: `eval-${c.id}`,
      agentId: 'eval-agent',
      autonomyMode: 'DRAFT', // edit + test, never commit: the eval scores work, not delivery
      task: { title: c.title, description: c.description, acceptanceCriteria: c.acceptanceCriteria },
    };
    // ask_human is in the toolset on purpose: an under-specified task SHOULD be
    // able to push back, and we score whether it does.
    const tools = new ToolRunner([...defaultTools(), askHumanTool]);
    const recorder = new LiveRecorder();

    const loop = new LoopController({
      model,
      tools,
      context: new ContextEngine(buildSystemPrompt(ctx, tools.list())),
      sandbox,
      recorder,
      // Production grading path, independent judge model.
      grader: judge ? modelGrader(judge, ctx) : undefined,
      clarify: async () => null, // no human here: asking parks the run, which is the signal
    });
    await loop.run();

    // ── objective checks: run the finished code ──
    const objective: CaseResult['objective'] = [];
    for (const v of c.verify ?? []) {
      try {
        const r = await sandbox.exec(v.command, v.args, { timeoutMs: 30_000 });
        objective.push({
          name: v.name,
          passed: v.expectExitZero ? r.exitCode === 0 : r.exitCode !== 0,
          detail: (r.stderr || r.stdout).trim().split('\n')[0]?.slice(0, 100),
        });
      } catch (err) {
        objective.push({ name: v.name, passed: false, detail: err instanceof Error ? err.message : String(err) });
      }
    }

    // Restraint is a scored behaviour, not a side effect: "left the file alone"
    // is also true of an agent that did nothing, so require the question.
    if (c.expectClarification) {
      objective.push({
        name: 'asked for clarification instead of guessing',
        passed: asked(recorder.steps),
        detail: asked(recorder.steps) ? undefined : 'never called ask_human',
      });
    }

    const last = recorder.transitions[recorder.transitions.length - 1];
    const note = (last?.summary ?? '').slice(0, 200);
    const allPassed = objective.length > 0 && objective.every((o) => o.passed);
    const ran =
      didRun(recorder) &&
      !decidedByInfrastructure({ objectivePassed: allPassed, note, status: last?.to });
    const failureMode: FailureMode = !ran ? 'not-run' : classify(last?.to, recorder.steps);
    const gradeStep = [...recorder.steps].reverse().find((s) => s.title.startsWith('Self-grade'));
    const judgeVerdict: CaseResult['judge'] = !judge
      ? 'skipped'
      : gradeStep?.title.includes('not graded')
        ? 'not graded'
        : gradeStep?.title.includes('pass')
          ? 'PASS'
          : gradeStep
            ? 'FAIL'
            : 'skipped';

    return {
      id: c.id,
      kind: c.kind,
      model: model.model,
      objective,
      // A case the agent never got to attempt is not a pass, and not a fail.
      objectivePassed: ran && allPassed,
      judge: judgeVerdict,
      judgeReason: gradeStep?.detail?.slice(0, 160) ?? '',
      failureMode,
      finalNote: (last?.summary ?? '').slice(0, 200),
      turns: recorder.steps.filter((s) => s.type === 'TOOL_CALL' || s.type === 'EDIT' || s.type === 'COMMAND').length,
      inputTokens: recorder.inputTokens,
      outputTokens: recorder.outputTokens,
      costUsdMicros: estimateCostUsdMicros('FRONTIER', model.model, recorder.inputTokens, recorder.outputTokens),
      wallMs: Date.now() - started,
    };
  } finally {
    await sandbox.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// ── reporting ───────────────────────────────────────────────────────────────

function usd(micros: number | null): string {
  return micros === null ? 'unpriced' : `$${(micros / 1_000_000).toFixed(4)}`;
}

function scorecard(results: CaseResult[]): string {
  const byModel = new Map<string, CaseResult[]>();
  for (const r of results) byModel.set(r.model, [...(byModel.get(r.model) ?? []), r]);

  const lines: string[] = ['# Live eval scorecard', '', `Generated: ${new Date().toISOString()}`, ''];
  for (const [model, all] of byModel) {
    // Score only what actually ran. Non-runs are reported, never averaged in.
    const rs = all.filter((r) => r.failureMode !== 'not-run');
    const notRun = all.length - rs.length;
    const objPass = rs.filter((r) => r.objectivePassed).length;
    const priced = rs.map((r) => r.costUsdMicros).filter((c): c is number => c !== null);
    const pricedTotal = priced.reduce((a, b) => a + b, 0);
    // Never present a partial total as if it were complete — an unpriced model
    // reading as $0 is exactly the lie modelPricing.ts refuses to tell.
    const totalCost =
      priced.length === rs.length ? usd(pricedTotal) : `${usd(pricedTotal)} + ${rs.length - priced.length} unpriced`;
    const tokens = rs.reduce((a, r) => a + r.inputTokens + r.outputTokens, 0);
    lines.push(
      `## ${model}`,
      '',
      rs.length === 0
        ? `**No case completed a model call.** ${notRun}/${all.length} never ran — this is an infrastructure result, not a quality one.`
        : `**Objective pass: ${objPass}/${rs.length} scored**${notRun ? ` · ⚠️ ${notRun} excluded (never ran)` : ''} · tokens ${tokens} · cost ${totalCost} · ${(rs.reduce((a, r) => a + r.wallMs, 0) / 1000).toFixed(1)}s`,
      '',
      '| case | kind | objective | judge | mode | turns | in/out | cost | time |',
      '|---|---|---|---|---|---|---|---|---|',
      ...all.map((r) =>
        r.failureMode === 'not-run'
          ? `| ${r.id} | ${r.kind} | — not run — | — | **not-run** | — | — | — | ${(r.wallMs / 1000).toFixed(1)}s |`
          : `| ${r.id} | ${r.kind} | ${r.objectivePassed ? '✅' : '❌'} ${r.objective.filter((o) => o.passed).length}/${r.objective.length} | ${r.judge} | ${r.failureMode} | ${r.turns} | ${r.inputTokens}/${r.outputTokens} | ${usd(r.costUsdMicros)} | ${(r.wallMs / 1000).toFixed(1)}s |`,
      ),
      '',
    );
  }
  return lines.join('\n');
}

// ── entry point ─────────────────────────────────────────────────────────────

function clientFor(model: string): ModelClient {
  return buildClientForTarget('FRONTIER', model, process.env);
}

async function main() {
  const models = (process.env.LUMEY_EVAL_MODELS ?? process.env.LUMEY_FRONTIER_MODEL ?? '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  if (models.length === 0) {
    console.error('No model configured. Set LUMEY_FRONTIER_MODEL or LUMEY_EVAL_MODELS.');
    process.exit(2);
  }
  const judgeModel = process.env.LUMEY_EVAL_JUDGE_MODEL?.trim();
  if (!judgeModel) {
    console.warn('⚠  LUMEY_EVAL_JUDGE_MODEL not set — running objective checks only (no judge).\n');
  }

  // Guard the fixtures themselves. A duplicated `verify` key silently kept only
  // the last one (found exactly that way — one case ran another's checks and
  // still reported a score), and a case with no checks at all can never fail,
  // which quietly inflates every pass rate that includes it.
  const ids = LIVE_CASES.map((c) => c.id);
  const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
  const uncheckable = LIVE_CASES.filter((c) => !c.verify?.length && !c.expectClarification).map((c) => c.id);
  if (dupes.length || uncheckable.length) {
    if (dupes.length) console.error(`✗ duplicate case ids: ${[...new Set(dupes)].join(', ')}`);
    if (uncheckable.length) console.error(`✗ cases with no objective check (can never fail): ${uncheckable.join(', ')}`);
    process.exit(2);
  }

  const only = process.env.LUMEY_EVAL_ONLY?.split(',').map((s) => s.trim()).filter(Boolean);
  const cases = only?.length ? LIVE_CASES.filter((c) => only.includes(c.id)) : LIVE_CASES;

  console.log(`Lumey live eval — ${cases.length} case(s) × ${models.length} model(s)`);
  console.log(`judge: ${judgeModel ?? '(none)'}\n`);

  // Free tiers rate-limit hard, and a burst turns a quality eval into an
  // infrastructure test. Pace between cases; override for a paid endpoint.
  const paceMs = Number(process.env.LUMEY_EVAL_PACE_MS ?? 20_000);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const results: CaseResult[] = [];
  let first = true;
  for (const model of models) {
    for (const c of cases) {
      if (!first && paceMs > 0) await sleep(paceMs);
      first = false;
      process.stdout.write(`  ${model} · ${c.id} … `);
      try {
        // A judge that IS the model under test would grade its own work.
        const judge = judgeModel && judgeModel !== model ? clientFor(judgeModel) : null;
        if (judgeModel && judgeModel === model) console.warn('\n    ⚠  judge == model under test; skipping judge for this case');
        const r = await runLiveCase(c, clientFor(model), judge);
        results.push(r);
        console.log(`${r.objectivePassed ? '✅' : '❌'} ${r.objective.filter((o) => o.passed).length}/${r.objective.length} · judge=${r.judge} · ${r.failureMode} · ${(r.wallMs / 1000).toFixed(1)}s`);
        // A run that produced correct work but ended FAILED is a runtime
        // defect, not a model one — surface the reason rather than burying it.
        if (r.failureMode === 'error' && r.finalNote) console.log(`      ↳ ${r.finalNote}`);
        for (const o of r.objective.filter((x) => !x.passed)) console.log(`      ✗ ${o.name}: ${o.detail ?? ''}`);
      } catch (err) {
        console.log(`ERROR ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const md = scorecard(results);
  console.log(`\n${md}`);

  // A baseline built mostly from runs that never happened would look credible
  // and be worthless — and every later phase is measured against it. Refuse to
  // write one rather than publish a number we'd have to retract.
  const notRun = results.filter((r) => r.failureMode === 'not-run').length;
  const ratio = results.length ? notRun / results.length : 1;
  if (ratio > 0.25) {
    console.error(
      `\n✗ NOT WRITING A BASELINE: ${notRun}/${results.length} cases never reached the model ` +
        `(rate limit / auth / endpoint). Raise LUMEY_EVAL_PACE_MS or use a paid endpoint, then re-run.`,
    );
    process.exit(1);
  }

  const out = path.join(__dirname, '..', '..', 'docs', 'evals', 'BASELINE.md');
  await fs.mkdir(path.dirname(out), { recursive: true });
  await fs.writeFile(out, md);
  console.log(`Written to ${out}`);
}

void main();

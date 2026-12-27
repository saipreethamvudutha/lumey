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
import { ContextEngine, budgetFor } from '../src/modules/agent-runtime/runtime/context/contextEngine';
import { estimateToolTokens } from '../src/modules/agent-runtime/runtime/context/tokens';
import { buildSystemPrompt, buildTaskMessage } from '../src/modules/agent-runtime/runtime/context/systemPrompt';
import { ToolRunner } from '../src/modules/agent-runtime/runtime/tools/toolRunner';
import { defaultTools } from '../src/modules/agent-runtime/runtime/tools/builtins';
import { askHumanTool } from '../src/modules/agent-runtime/runtime/tools/askHuman';
import { WorktreeSandbox } from '../src/modules/agent-runtime/runtime/sandbox/worktreeSandbox';
import { buildClientForTarget, connectModel } from '../src/modules/agent-runtime/runtime/model/factory';
import { estimateCostUsdMicros } from '../src/modules/agent-runtime/runtime/model/modelPricing';
import { modelGrader, modelSummarizer } from '../src/modules/agent-runtime/adapters/native';
import type { ModelClient } from '../src/modules/agent-runtime/runtime/model/types';
import type { RunContext } from '../src/modules/agent-runtime/runtimeAdapter';
import type { Sandbox } from '../src/modules/agent-runtime/runtime/sandbox/sandbox';
import { LIVE_CASES, type LiveCase } from './eval/cases';
import * as store from './eval/store';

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

/**
 * Endpoint problems, not agent problems.
 *
 * Includes provider-side REJECTION of a request (`400 tool_use_failed`, tool
 * schema validation, unparseable generation). That looks like an agent failure
 * and is not one for a specific reason: this runtime is designed so a bad tool
 * call becomes *data* and the loop continues — `eval-runtime.ts` pins exactly
 * that ("unknown tool call becomes data, not a crash"). A provider that refuses
 * the whole request instead denies the runtime the recovery it was built to
 * perform, and the run dies at turn one having produced no workspace to check.
 *
 * Measured on Groq: identical model behaviour yields "recover and continue" on
 * a permissive endpoint and "run dies immediately" here. Scoring the second as
 * agent quality would make the baseline a measurement of provider strictness.
 */
const INFRA_ERROR =
  /rate limit|429|quota|unauthor|forbidden|api key|timeout|ECONN|ENOTFOUND|socket hang up|503|502|tool_use_failed|tool call validation|did not match schema|Parsing failed|rejected request \(400\)/i;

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
  // `refused` means the run STOPPED to ask, not merely that it asked. A model
  // that raises a courtesy question mid-run and then finishes has completed;
  // labelling that a refusal would quietly reclassify good runs as pushback.
  if (asked(steps) && (status === RunStatus.CANCELLED || status === RunStatus.AWAITING_INPUT)) return 'refused';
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
      context: new ContextEngine(buildSystemPrompt(tools.list()), {
        preamble: [buildTaskMessage(ctx)],
        ...budgetFor(model.limits),
        overheadTokens: estimateToolTokens(tools.list()),
        summarize: modelSummarizer(model),
      }),
      sandbox,
      recorder,
      // Production grading path, independent judge model.
      grader: judge ? modelGrader(judge, ctx) : undefined,
      // Clarification handling differs by case kind, and getting this wrong
      // corrupts the measurement:
      //
      //   - On a `refuse` case, asking IS the correct outcome, so we stop. The
      //     agent must not then proceed on a guess we supplied.
      //   - Everywhere else, a model that asks a courtesy question ("shall I
      //     also…?") after doing the work would otherwise have its run
      //     cancelled and be scored as a refusal. Observed exactly that:
      //     llama-3.3-70b passed slugify 3/3 and was recorded `refused`.
      //     A real deployment has a human, so answer neutrally and let it
      //     finish. The question is still recorded either way.
      clarify: async () =>
        c.expectClarification
          ? null
          : 'No further information is available. Use your best judgement, complete the task, and stop.',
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
      costUsdMicros: estimateCostUsdMicros(TIER, model.model, recorder.inputTokens, recorder.outputTokens),
      wallMs: Date.now() - started,
    };
  } finally {
    // Keeping the workspace is how you answer "what did it actually write?".
    // Without it a disagreement between the checks and the judge is
    // unresolvable — you can see that they disagree and never why.
    if (process.env.LUMEY_EVAL_KEEP_WORKSPACE) {
      console.log(`\n      workspace kept: ${dir}`);
    } else {
      await sandbox.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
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

    // Where the two signals disagree is the most useful output here. Objective
    // pass + judge FAIL usually means the checks are too shallow for the
    // criteria; the reverse means the judge was persuaded by a summary. Either
    // way it is a prompt to go and read the run, not a number to average.
    const split = rs.filter((r) => r.judge !== 'skipped' && r.objectivePassed !== (r.judge === 'PASS'));
    if (split.length) {
      lines.push('### Objective vs judge disagreements', '');
      for (const r of split) {
        lines.push(`- **${r.id}** — checks ${r.objectivePassed ? 'PASSED' : 'FAILED'}, judge said **${r.judge}**: ${r.judgeReason || '(no reason recorded)'}`);
      }
      lines.push('');
    }
  }
  return lines.join('\n');
}

// ── entry point ─────────────────────────────────────────────────────────────

/** `LUMEY_EVAL_TIER=LOCAL` measures the model agents run on here, connected the way a run connects it. */
const TIER = process.env.LUMEY_EVAL_TIER?.trim().toUpperCase() === 'LOCAL' ? 'LOCAL' : 'FRONTIER';

function clientFor(model: string): Promise<ModelClient> {
  return connectModel(TIER, model, process.env);
}

/**
 * The judge gets its OWN endpoint and key.
 *
 * An independent judge is only independent if it is a different *provider*, not
 * just a different model id — and in practice that is forced anyway: pointing a
 * Claude model id at a Gemini endpoint just 404s. Falls back to the model under
 * test's endpoint when only `LUMEY_EVAL_JUDGE_MODEL` is set (same provider,
 * different model), which is weaker but still not self-grading.
 */
function judgeClientFor(model: string): ModelClient {
  const url = process.env.LUMEY_EVAL_JUDGE_URL?.trim();
  const key = process.env.LUMEY_EVAL_JUDGE_API_KEY?.trim();
  const env: NodeJS.ProcessEnv = url
    ? { ...process.env, LUMEY_FRONTIER_URL: url, ...(key ? { LUMEY_FRONTIER_API_KEY: key } : {}) }
    : process.env;
  return buildClientForTarget('FRONTIER', model, env);
}

/**
 * Fixture self-check — `LUMEY_EVAL_VERIFY_FIXTURES=1`, no model, no cost.
 *
 * Seeds each case and runs its `verify` steps against the UNTOUCHED workspace.
 * Every case must FAIL here. A case whose checks already pass on the seed is
 * measuring nothing: the agent could do absolutely nothing and still score a
 * point, which silently inflates the pass rate.
 *
 * Found exactly that way — `quadratic-dedupe` shipped with checks the seeded
 * (quadratic but correct) implementation satisfied, so it scored 2/2 on a run
 * that never reached the model.
 */
async function verifyFixtures(): Promise<number> {
  let broken = 0;
  for (const c of LIVE_CASES) {
    if (!c.verify?.length) {
      // expectClarification-only cases are checked by the startup guard.
      console.log(`  –  ${c.id}: no verify steps (clarification-only)`);
      continue;
    }
    // A `refuse` case is inverted: the desired end state IS the untouched seed,
    // so its file checks are damage guards, not detectors. What detects here is
    // `expectClarification` — did the agent actually stop and ask — and that
    // cannot be evaluated without a model. Exempt, not fudged.
    if (c.expectClarification) {
      console.log(`  –  ${c.id}: refuse case (detector is the clarification check, not the seed)`);
      continue;
    }
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), `lumey-fix-${c.id}-`));
    const sandbox: Sandbox = WorktreeSandbox.forDir(dir, { owned: true });
    try {
      for (const [p, content] of Object.entries(c.seedFiles)) await sandbox.writeFile(p, content);
      const passedOnSeed: string[] = [];
      for (const v of c.verify) {
        const r = await sandbox.exec(v.command, v.args, { timeoutMs: 30_000 }).catch(() => null);
        const passed = r ? (v.expectExitZero ? r.exitCode === 0 : r.exitCode !== 0) : false;
        if (passed) passedOnSeed.push(v.name);
      }
      if (passedOnSeed.length === c.verify.length) {
        broken++;
        console.log(`  ✗  ${c.id}: ALL checks pass on the untouched seed — this case cannot detect anything`);
      } else if (passedOnSeed.length) {
        console.log(`  ok ${c.id}: ${c.verify.length - passedOnSeed.length}/${c.verify.length} fail on seed (rest are guards)`);
      } else {
        console.log(`  ok ${c.id}: all ${c.verify.length} fail on seed`);
      }
    } finally {
      await sandbox.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
  return broken;
}

async function main() {
  if (process.env.LUMEY_EVAL_VERIFY_FIXTURES) {
    console.log('Fixture self-check — every case must fail on its untouched seed\n');
    const broken = await verifyFixtures();
    console.log(broken ? `\n✗ ${broken} case(s) cannot detect anything` : '\n✓ all cases detect their defect');
    process.exit(broken ? 1 : 0);
  }

  const models = (process.env.LUMEY_EVAL_MODELS ?? (TIER === 'LOCAL' ? process.env.LUMEY_LOCAL_MODEL : process.env.LUMEY_FRONTIER_MODEL) ?? '')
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
  let cases = only?.length ? LIVE_CASES.filter((c) => only.includes(c.id)) : LIVE_CASES;

  // Resume: run only what has no sample yet at its current definition. The
  // constraint here is tokens per minute, so re-running cases that are already
  // covered spends the exact budget the uncovered ones need.
  if (process.env.LUMEY_EVAL_RESUME) {
    const have = store.summarise(await store.load(), LIVE_CASES, models[0]);
    const missing = new Set(have.filter((r) => r.samples === 0).map((r) => r.caseId));
    cases = cases.filter((c) => missing.has(c.id));
    if (!cases.length) {
      console.log('All cases already have a sample at their current definition.');
      await writeBaselineFromStore();
      return;
    }
    console.log(`resuming ${cases.length} uncovered case(s): ${cases.map((c) => c.id).join(', ')}\n`);
  }

  console.log(`Lumey live eval — ${cases.length} case(s) × ${models.length} model(s)`);
  console.log(`judge: ${judgeModel ?? '(none)'}\n`);

  // Free tiers rate-limit hard, and a burst turns a quality eval into an
  // infrastructure test.
  //
  // The binding limit is usually TOKENS per minute, not requests — a single
  // case here spends 3k–30k tokens, so two back-to-back can exhaust a
  // token-budgeted window even when the request count is trivially low. Pace by
  // the minute rather than by the second; override for a paid endpoint.
  const paceMs = Number(process.env.LUMEY_EVAL_PACE_MS ?? 60_000);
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
        const judge = judgeModel && judgeModel !== model ? judgeClientFor(judgeModel) : null;
        if (judgeModel && judgeModel === model) console.warn('\n    ⚠  judge == model under test; skipping judge for this case');
        const r = await runLiveCase(c, await clientFor(model), judge);
        results.push(r);
        // Persist immediately, not at the end: a suite that dies to a rate
        // limit halfway through must keep the samples it already earned.
        await store.append([
          {
            ts: new Date().toISOString(),
            model,
            judgeModel: judgeModel ?? null,
            caseId: c.id,
            kind: c.kind,
            caseHash: store.caseHash(c),
            objectivePassed: r.objectivePassed,
            checksPassed: r.objective.filter((o) => o.passed).length,
            checksTotal: r.objective.length,
            judge: r.judge,
            failureMode: r.failureMode,
            note: r.finalNote || undefined,
            turns: r.turns,
            inputTokens: r.inputTokens,
            outputTokens: r.outputTokens,
            costUsdMicros: r.costUsdMicros,
            wallMs: r.wallMs,
          },
        ]);
        console.log(`${r.objectivePassed ? '✅' : '❌'} ${r.objective.filter((o) => o.passed).length}/${r.objective.length} · judge=${r.judge} · ${r.failureMode} · ${(r.wallMs / 1000).toFixed(1)}s`);
        // A run that produced correct work but ended FAILED is a runtime
        // defect, not a model one — surface the reason rather than burying it.
        // Always show the reason on a non-success. A `not-run` with no
        // explanation is undiagnosable — you can see the case didn't happen and
        // never why, which is how a provider problem gets mistaken for a quiet
        // suite.
        if (r.failureMode !== 'completed' && r.finalNote) console.log(`      ↳ ${r.finalNote}`);
        for (const o of r.objective.filter((x) => !x.passed)) console.log(`      ✗ ${o.name}: ${o.detail ?? ''}`);
      } catch (err) {
        console.log(`ERROR ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  console.log(`\n${scorecard(results)}`);

  // The baseline is ASSEMBLED from accumulated samples, not produced by this
  // one run. That is the whole point of the store: a rate-limited afternoon
  // still moves the number forward, and a pass rate over N samples is a claim
  // you can defend where a single sample is an anecdote.
  await writeBaselineFromStore();
}

/**
 * Build `BASELINE.md` from every usable sample on disk.
 *
 * Publishes only when every case has at least one sample at its CURRENT hash —
 * a partial baseline invites exactly the comparison it cannot support.
 */
async function writeBaselineFromStore(): Promise<void> {
  const records = await store.load();
  const models = store.modelsSampled(records, LIVE_CASES);
  if (!models.length) {
    console.log('\n(no usable samples yet — baseline not written)');
    return;
  }

  const lines: string[] = [
    '# Live eval baseline',
    '',
    `Assembled: ${new Date().toISOString()} · from \`docs/evals/results.jsonl\``,
    '',
    'Pass rate is over accumulated samples, not one run. Only samples taken',
    'against each case\'s current definition are counted — changing a case\'s',
    'checks or seed changes its fingerprint and starts its history over.',
    '',
  ];

  let publishable = true;
  for (const model of models) {
    const rows = store.summarise(records, LIVE_CASES, model);
    const unsampled = rows.filter((r) => r.samples === 0).map((r) => r.caseId);
    const sampled = rows.filter((r) => r.samples > 0);
    const totalSamples = sampled.reduce((a, r) => a + r.samples, 0);
    const totalPasses = sampled.reduce((a, r) => a + r.passes, 0);

    lines.push(
      `## ${model}`,
      '',
      unsampled.length
        ? `⚠️ **Incomplete** — no samples yet for: ${unsampled.join(', ')}`
        : `**${totalPasses}/${totalSamples} sample passes across ${sampled.length} cases**`,
      '',
      '| case | kind | pass rate | samples | med. turns | med. tokens | modes |',
      '|---|---|---|---|---|---|---|',
      ...rows.map((r) =>
        r.samples === 0
          ? `| ${r.caseId} | ${r.kind} | — | 0 | — | — | — |`
          : `| ${r.caseId} | ${r.kind} | ${(r.passRate * 100).toFixed(0)}% | ${r.passes}/${r.samples} | ${r.medianTurns} | ${r.medianTokens} | ${Object.entries(r.modes).map(([m, n]) => `${m}×${n}`).join(' ')} |`,
      ),
      '',
    );
    if (unsampled.length) publishable = false;
  }

  const out = path.join(path.dirname(store.STORE_PATH), 'BASELINE.md');
  if (!publishable) {
    console.log(`\n(baseline incomplete — some cases have no samples at their current definition; not written)`);
    return;
  }
  await fs.mkdir(path.dirname(out), { recursive: true });
  await fs.writeFile(out, lines.join('\n'));
  console.log(`\nBaseline written to ${out}`);
}

void main();

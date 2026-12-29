/**
 * Append-only results store for the live eval.
 *
 * Replaces "one clean run produces the baseline" with "samples accumulate and
 * the baseline is assembled from them". That change solves two problems at
 * once, which is why it is worth the indirection:
 *
 *   1. **Rate limits stop being a blocker.** A free tier cannot reliably give
 *      you nine consecutive successes, but it can easily give you nine cases
 *      sampled over an afternoon. A run that gets 429'd simply contributes
 *      nothing and is retried later.
 *   2. **Single samples stop being mistaken for measurements.** The same case
 *      has returned `error` on one run and `completed` on the next with
 *      identical input. A pass rate over N samples is a number you can defend;
 *      one sample is an anecdote.
 *
 * ── The subtlety that makes this correct ────────────────────────────────────
 *
 * Samples are only comparable if the CASE was the same when they were taken.
 * We changed `path-traversal`'s checks mid-programme after discovering they
 * accepted vulnerable fixes — samples from before that change describe a
 * different, weaker question and must never be averaged with samples from
 * after it.
 *
 * So every record carries a `caseHash` over everything that affects the
 * verdict (criteria, seed files, verify steps). Aggregation groups by
 * `(case, caseHash, model)` and reports only samples matching the case's
 * CURRENT definition. Older samples stay on disk as history; they just don't
 * silently contaminate a score.
 */
import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import type { LiveCase } from './cases';

/** `LUMEY_EVAL_STORE` keeps an experiment out of the published results. */
export const STORE_PATH = process.env.LUMEY_EVAL_STORE || path.join(__dirname, '..', '..', '..', 'docs', 'evals', 'results.jsonl');

export interface ResultRecord {
  readonly ts: string;
  readonly model: string;
  readonly judgeModel: string | null;
  readonly caseId: string;
  readonly kind: LiveCase['kind'];
  /** Fingerprint of the case definition — see the note above. */
  readonly caseHash: string;
  readonly objectivePassed: boolean;
  readonly checksPassed: number;
  readonly checksTotal: number;
  readonly judge: string;
  readonly failureMode: string;
  /** Why the run ended — without it a stored sample cannot be re-diagnosed later. */
  readonly note?: string;
  readonly turns: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsdMicros: number | null;
  readonly wallMs: number;
}

/**
 * Fingerprint everything that can change the verdict. Deliberately includes the
 * seed files: changing what the agent starts from changes the task, even when
 * the criteria read the same.
 */
export function caseHash(c: LiveCase): string {
  const material = JSON.stringify({
    id: c.id,
    kind: c.kind,
    title: c.title,
    description: c.description,
    acceptanceCriteria: c.acceptanceCriteria,
    seedFiles: Object.entries(c.seedFiles).sort(([a], [b]) => a.localeCompare(b)),
    verify: (c.verify ?? []).map((v) => [v.name, v.command, v.args, v.expectExitZero]),
    expectClarification: !!c.expectClarification,
  });
  return createHash('sha256').update(material).digest('hex').slice(0, 12);
}

export async function append(records: readonly ResultRecord[]): Promise<void> {
  if (!records.length) return;
  await fs.mkdir(path.dirname(STORE_PATH), { recursive: true });
  await fs.appendFile(STORE_PATH, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

export async function load(): Promise<ResultRecord[]> {
  const raw = await fs.readFile(STORE_PATH, 'utf8').catch(() => '');
  return raw
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      // A malformed line is skipped, never fatal — a corrupt tail must not cost
      // us the whole history.
      try {
        return [JSON.parse(line) as ResultRecord];
      } catch {
        return [];
      }
    });
}

// ── aggregation ─────────────────────────────────────────────────────────────

export interface CaseSummary {
  readonly caseId: string;
  readonly kind: string;
  readonly samples: number;
  readonly passes: number;
  readonly passRate: number;
  readonly medianTurns: number;
  readonly medianTokens: number;
  readonly costUsdMicros: number | null;
  readonly modes: Record<string, number>;
}

function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

/**
 * Summarise the samples for one model, keeping only those taken against each
 * case's CURRENT definition. `not-run` records are history, not evidence, and
 * are excluded here exactly as they are excluded from a single run's score.
 */
export function summarise(
  records: readonly ResultRecord[],
  cases: readonly LiveCase[],
  model: string,
): CaseSummary[] {
  const current = new Map(cases.map((c) => [c.id, caseHash(c)]));
  return cases.map((c) => {
    const mine = records.filter(
      (r) => r.caseId === c.id && r.model === model && r.caseHash === current.get(c.id) && r.failureMode !== 'not-run',
    );
    const passes = mine.filter((r) => r.objectivePassed).length;
    const priced = mine.map((r) => r.costUsdMicros).filter((x): x is number => x !== null);
    const modes: Record<string, number> = {};
    for (const r of mine) modes[r.failureMode] = (modes[r.failureMode] ?? 0) + 1;
    return {
      caseId: c.id,
      kind: c.kind,
      samples: mine.length,
      passes,
      passRate: mine.length ? passes / mine.length : 0,
      medianTurns: median(mine.map((r) => r.turns)),
      medianTokens: median(mine.map((r) => r.inputTokens + r.outputTokens)),
      costUsdMicros: priced.length === mine.length && mine.length ? median(priced) : null,
      modes,
    };
  });
}

/** Models that have at least one usable sample at a current case hash. */
export function modelsSampled(records: readonly ResultRecord[], cases: readonly LiveCase[]): string[] {
  const current = new Set(cases.map((c) => caseHash(c)));
  return [
    ...new Set(records.filter((r) => current.has(r.caseHash) && r.failureMode !== 'not-run').map((r) => r.model)),
  ].sort();
}

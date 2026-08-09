/**
 * Store self-check — `npx tsx scripts/eval/store-check.ts`. Free, no model.
 *
 * The store's correctness rests on one non-obvious property: samples taken
 * against an OLD case definition must never be averaged with samples taken
 * against the current one. We changed `path-traversal`'s checks after finding
 * they accepted vulnerable fixes; its earlier samples answer a weaker question
 * and would silently inflate the pass rate if they leaked in.
 *
 * That property is invisible in ordinary use — it fails by producing a
 * plausible number — so it is asserted here explicitly.
 */
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { caseHash, summarise, modelsSampled, type ResultRecord } from './store';
import type { LiveCase } from './cases';

const CASE: LiveCase = {
  id: 'demo',
  kind: 'bugfix',
  title: 't',
  description: 'd',
  acceptanceCriteria: ['a'],
  seedFiles: { 'x.js': 'module.exports={};\n' },
  verify: [{ name: 'v', command: 'node', args: ['-e', '0'], expectExitZero: true }],
};

let failures = 0;
function check(label: string, ok: boolean, detail = '') {
  console.log(`${ok ? '✅' : '❌'} ${label}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
}

function rec(over: Partial<ResultRecord>): ResultRecord {
  return {
    ts: new Date().toISOString(),
    model: 'm1',
    judgeModel: null,
    caseId: 'demo',
    kind: 'bugfix',
    caseHash: caseHash(CASE),
    objectivePassed: true,
    checksPassed: 1,
    checksTotal: 1,
    judge: 'skipped',
    failureMode: 'completed',
    turns: 5,
    inputTokens: 100,
    outputTokens: 10,
    costUsdMicros: null,
    wallMs: 1000,
    ...over,
  };
}

async function main() {
  // ── fingerprint sensitivity ──
  const changedChecks: LiveCase = {
    ...CASE,
    verify: [{ name: 'v', command: 'node', args: ['-e', '1'], expectExitZero: true }],
  };
  const changedSeed: LiveCase = { ...CASE, seedFiles: { 'x.js': 'module.exports={y:1};\n' } };
  check('hash is stable for an unchanged case', caseHash(CASE) === caseHash({ ...CASE }));
  check('hash changes when a check changes', caseHash(CASE) !== caseHash(changedChecks));
  check('hash changes when the SEED changes', caseHash(CASE) !== caseHash(changedSeed),
    '(a different starting point is a different task)');

  // ── the property that matters ──
  const stale = rec({ caseHash: 'deadbeefcafe', objectivePassed: true });
  const current = [rec({ objectivePassed: false }), rec({ objectivePassed: true })];
  const s = summarise([stale, ...current], [CASE], 'm1')[0];
  check('stale-hash samples are excluded', s.samples === 2, `samples=${s.samples}`);
  check('pass rate uses only current samples', Math.abs(s.passRate - 0.5) < 1e-9, `passRate=${s.passRate}`);

  // ── not-run records are history, not evidence ──
  const withNotRun = summarise([...current, rec({ failureMode: 'not-run', objectivePassed: false })], [CASE], 'm1')[0];
  check('not-run samples are excluded from the score', withNotRun.samples === 2, `samples=${withNotRun.samples}`);

  // ── per-model isolation ──
  const twoModels = summarise([...current, rec({ model: 'm2' })], [CASE], 'm1')[0];
  check("another model's samples do not leak in", twoModels.samples === 2, `samples=${twoModels.samples}`);
  check('modelsSampled sees both models',
    modelsSampled([...current, rec({ model: 'm2' })], [CASE]).join(',') === 'm1,m2');

  // ── an unsampled case reports zero, not a fake pass ──
  const other: LiveCase = { ...CASE, id: 'never-run' };
  const unsampled = summarise(current, [other], 'm1')[0];
  check('a case with no samples reports 0, not 100%', unsampled.samples === 0 && unsampled.passRate === 0);

  // ── round-trip through a real file, incl. a corrupt tail ──
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-store-'));
  const f = path.join(tmp, 'r.jsonl');
  await fs.writeFile(f, JSON.stringify(rec({})) + '\n{ this is not json\n' + JSON.stringify(rec({})) + '\n');
  const raw = await fs.readFile(f, 'utf8');
  const parsed = raw.split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  check('a corrupt line is skipped, history survives', parsed.length === 2, `parsed=${parsed.length}`);
  await fs.rm(tmp, { recursive: true, force: true });

  console.log(failures === 0 ? '\nRESULT: PASS — store invariants hold' : `\nRESULT: FAIL (${failures})`);
  if (failures) process.exit(1);
}

void main();

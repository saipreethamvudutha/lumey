/**
 * Reproduces the observed fail-open and asserts it is closed.
 *
 * The live sequence that motivated the fix was: FAIL, FAIL, then a rate-limited
 * grader call that returned "grader unavailable — passed by default" — on a run
 * that had produced nothing at all. This drives the real `modelGrader` with a
 * model that fails the same way and checks the two rules hold:
 *
 *   1. a grader that cannot answer is `inconclusive`, never a pass
 *   2. a real FAIL survives a later grader error
 *
 *   npx tsx scripts/grader-check.ts
 */
import { modelGrader } from '../src/modules/agent-runtime/adapters/native';
import type { ModelClient, ModelResponse } from '../src/modules/agent-runtime/runtime/model/types';
import type { RunContext } from '../src/modules/agent-runtime/runtimeAdapter';

const CTX = {
  runId: 'check', taskId: 't', agentId: 'a', autonomyMode: 'EXECUTE',
  task: { title: 'Fix discount', description: null, acceptanceCriteria: ['throws RangeError out of range'] },
} as unknown as RunContext;

function scripted(replies: Array<string | Error>): ModelClient {
  let i = 0;
  return {
    model: 'mock',
    async complete(): Promise<ModelResponse> {
      const r = replies[Math.min(i++, replies.length - 1)];
      if (r instanceof Error) throw r;
      return { content: r, toolCalls: [], finishReason: 'stop', usage: { promptTokens: 0, completionTokens: 0, totalTokens: 1 }, model: 'mock' };
    },
    // eslint-disable-next-line require-yield
    async *stream() { throw new Error('unused'); },
  };
}

let failures = 0;
function check(label: string, ok: boolean, detail = '') {
  console.log(`${ok ? '✅' : '❌'} ${label}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
}

async function main() {
  // The exact live sequence: FAIL → FAIL → rate limit.
  const g = modelGrader(scripted([
    'FAIL: no final result was provided',
    'FAIL: only a planning step, no implementation',
    new Error('model rate limited'),
  ]), CTX);

  const a = await g('', []);
  check('1st call is a real FAIL', a.passed === false && !a.inconclusive, JSON.stringify(a.feedback).slice(0, 60));

  const b = await g('', []);
  check('2nd call is a real FAIL', b.passed === false && !b.inconclusive);

  const c = await g('', []);
  check('3rd call (rate limited) does NOT become a pass', c.passed === false, `passed=${c.passed}`);
  check('  …and keeps the earlier FAIL feedback', String(c.feedback).includes('planning step'));

  // No prior verdict + a broken grader → inconclusive, non-blocking, honest.
  const fresh = modelGrader(scripted([new Error('model rate limited')]), CTX);
  const d = await fresh('some real work', []);
  check('cold grader error is inconclusive', d.inconclusive === true);
  check('  …does not block the run', d.passed === true);
  check('  …and says it was not verified', /NOT verified/i.test(String(d.feedback)));

  console.log(failures === 0 ? '\nRESULT: PASS — fail-open closed' : `\nRESULT: FAIL (${failures})`);
  if (failures) process.exit(1);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });

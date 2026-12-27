/**
 * A second opinion that has not seen the code.
 *
 * Tests written by the team can agree with a bug, and a small model that reads the code
 * tends to approve it. So a reviewer first works out examples from the goal alone, and
 * the platform runs them. Works for JavaScript and TypeScript modules that export
 * functions or classes; for anything else there are no examples, and nobody claims any.
 */
import type { Sandbox } from '../agent-runtime/runtime/sandbox/sandbox';
import { fenceTaskBrief } from '../agent-runtime/runtime/security/untrustedContent';
import type { ModelClient } from '../agent-runtime/runtime/model/types';
import { extractJson, isTestFile } from './plan';

interface Example { readonly setup: string; readonly call: string; readonly gives: unknown }
interface Outcome { readonly state: 'same' | 'different' | 'skipped'; readonly got?: string }

export interface GoalExamples {
  /** Examples that ran, could be compared and were not themselves judged wrong. */
  readonly ran: number;
  /** Where the code disagrees with the goal, in words. */
  wrong: string[];
  /** Enough disagreement to ask for a fix. A single one may be the example's own mistake. */
  readonly sure: boolean;
}

const MAX_FILES = 3;
const RUN = { timeoutMs: 20_000, maxOutputBytes: 200_000 };
const MARK = '@@lumey-examples@@';

const LOAD = `
import { pathToFileURL } from 'node:url'; import { resolve } from 'node:path';
const [files, checks] = JSON.parse(process.argv[1]); const all = {}, found = {};
for (const f of files) {
  try {
    const m = await import(pathToFileURL(resolve(f)).href); const d = m.default;
    const has = { ...(d && typeof d === 'object' ? d : {}), ...m }; delete has.default; delete has['module.exports'];
    if (typeof d === 'function' && /^[\\w$]+$/.test(d.name)) has[d.name] ??= d;
    for (const [k, v] of Object.entries(has)) if (typeof v === 'function' && !(k in all)) { all[k] = v; (found[f] ??= []).push(k); }
  } catch {}
}
const plain = (v) => v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || (Array.isArray(v) ? v.every(plain) : typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v)) && Object.values(v).every(plain));
const same = (a, b) => typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) <= 0.01 : a && b && typeof a === 'object' && typeof b === 'object' ? Array.isArray(a) === Array.isArray(b) && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => k in b && same(a[k], b[k])) : a === b;
const out = [];
for (const c of checks) {
  try {
    const got = await new Function(...Object.keys(all), c.setup + '\\nreturn (' + c.call + '\\n)')(...Object.values(all));
    out.push(!plain(got) || (got === null) !== (c.gives === null) || typeof got !== typeof c.gives ? { state: 'skipped' } : same(got, c.gives) ? { state: 'same' } : { state: 'different', got: JSON.stringify(got) });
  } catch { out.push({ state: 'skipped' }); }
}
process.stdout.write('\\n${MARK}' + JSON.stringify({ found, out }) + '\\n', () => process.exit(0));
`;

async function load(sandbox: Sandbox, files: string[], checks: Example[], signal?: AbortSignal): Promise<{ found: Record<string, string[]>; out: Outcome[] } | null> {
  const r = await sandbox.exec('node', ['--input-type=module', '-e', LOAD, JSON.stringify([files, checks])], { ...RUN, signal });
  const line = r.stdout.split('\n').reverse().find((l) => l.startsWith(MARK));
  try {
    return line ? JSON.parse(line.slice(MARK.length)) : null;
  } catch {
    return null;
  }
}

const VALUE = [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }];
const LIST = { type: 'array', items: { anyOf: VALUE } };
const ANY = { anyOf: [...VALUE, { type: 'object', additionalProperties: { anyOf: [...VALUE, LIST] } }, { type: 'array', items: { anyOf: [...VALUE, LIST, { type: 'object', additionalProperties: { anyOf: VALUE } }] } }] };
const EXAMPLES_SCHEMA = {
  type: 'object', required: ['checks'],
  properties: { checks: { type: 'array', minItems: 3, maxItems: 5, items: { type: 'object', required: ['setup', 'call', 'gives'], properties: { setup: { type: 'string' }, call: { type: 'string' }, gives: ANY } } } },
};
const ASK = [
  'You write example checks for a small program from its goal alone. You cannot see the code, so work out by yourself what the goal says must happen.',
  'Each check has three parts. `setup`: JavaScript statements to run first, or an empty string. `call`: ONE JavaScript expression that gives a value. `gives`: the value the goal says it must give, as JSON.',
  'The exported names are already loaded: never use require or import. Every check stands alone: it repeats its own setup.',
  'Use small, ordinary inputs whose answer the goal makes certain, each showing a different thing the goal asks for. Leave out what the goal does not settle, such as errors or odd input, and do not check files, tests or documentation.',
  'Example for another program: {"setup":"const s = new Stack(); s.push(4); s.push(7);","call":"s.size()","gives":2}',
  'Answer with JSON only: {"checks":[{"setup":"...","call":"...","gives":...}]}',
].join('\n');

const JUDGE_SCHEMA = { type: 'object', required: ['why', 'answer'], properties: { why: { type: 'string' }, answer: { type: 'string', enum: ['A', 'B', 'neither'] } } };
const JUDGE = 'Two programs were written for the same goal and give different results. Say which result follows the goal. Work it out from the goal one rule at a time in `why`, then answer with JSON only: {"why":"...","answer":"A", "B" or "neither"}';

/** Small models quote values twice and load what is already loaded. */
export function readExamples(reply: string): Example[] {
  const checks = (extractJson(reply) as { checks?: unknown } | null)?.checks;
  if (!Array.isArray(checks)) return [];
  return checks.slice(0, 5).flatMap((c: Record<string, unknown> | null) => {
    if (typeof c?.call !== 'string' || !c.call.trim() || !('gives' in c)) return [];
    let gives = c.gives;
    if (typeof gives === 'string' && /^["{[]/.test(gives)) {
      try { gives = JSON.parse(gives); } catch { /* a string that only looks like JSON */ }
    }
    const setup = (typeof c.setup === 'string' ? c.setup : '').split(/(?<=;)\s*|\n/).filter((l) => !/\brequire\(|^\s*import\b/.test(l)).join('\n');
    return [{ setup, call: c.call.trim().replace(/;+$/, ''), gives }];
  });
}

export async function goalExamples(o: {
  goal: string; files: readonly string[]; sandbox: Sandbox; model: ModelClient; signal?: AbortSignal;
  onUsage: (u: { promptTokens: number; completionTokens: number; totalTokens: number }) => Promise<void>;
}): Promise<GoalExamples | null> {
  const files = o.files.filter((f) => /\.[cm]?[jt]s$/.test(f) && !/\.d\.ts$|\.config\./.test(f) && !isTestFile(f)).slice(0, MAX_FILES);
  if (!files.length) return null;
  const seen = await load(o.sandbox, files, [], o.signal);
  if (!seen || !Object.keys(seen.found).length) return null;

  const ask = async (system: string, user: string, responseSchema: Record<string, unknown>, maxTokens: number) => {
    const r = await o.model.complete({ messages: [{ role: 'system', content: system }, { role: 'user', content: user }], responseSchema, temperature: 0, maxTokens, signal: o.signal });
    await o.onUsage(r.usage);
    return r.content;
  };
  const names = Object.entries(seen.found).map(([f, n]) => `Exported by ${f}: ${n.join(', ')}`).join('\n');
  const examples = readExamples(await ask(ASK, `${fenceTaskBrief(o.goal)}\n\n${names}`, EXAMPLES_SCHEMA, 1_500));
  if (!examples.length) return null;
  const out = (await load(o.sandbox, files, examples, o.signal))?.out ?? [];

  const wrong: string[] = [];
  for (const [i, c] of examples.entries()) {
    const r = out[i];
    if (r?.state !== 'different' || r.got === undefined) continue;
    const want = JSON.stringify(c.gives);
    const [a, b] = [want, r.got].sort(); // neither the order nor the wording says which one is the code
    const code = [c.setup, c.call].filter(Boolean).join('\n');
    const answer = (extractJson(await ask(JUDGE, `${fenceTaskBrief(o.goal)}\n\n${code}\n\nA: ${a}\nB: ${b}`, JUDGE_SCHEMA, 400)) as { answer?: unknown } | null)?.answer;
    if ((answer === 'A' ? a : answer === 'B' ? b : null) === want) wrong.push(`${code.replace(/\s*\n\s*/g, ' ').slice(0, 300)} gives ${r.got.slice(0, 200)}, but the goal says ${want.slice(0, 200)}`);
  }
  // An example that was itself judged wrong proves nothing either way, so it does not count.
  const ran = out.filter((r) => r.state === 'same').length + wrong.length;
  return ran ? { ran, wrong, sure: wrong.length >= 2 } : null;
}

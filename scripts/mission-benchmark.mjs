/**
 * How well does your model do real team work? Gives small goals to a team on the running app
 * and grades what comes out with checks that neither the agents nor Lumey can see.
 *
 *   LUMEY_EMAIL=... LUMEY_PASSWORD=... node scripts/mission-benchmark.mjs [rounds] [goal,goal]
 *
 * Run it on the computer Lumey runs on: it reads the finished work from the project's git
 * repository. It creates one project for each mission and leaves them for you to look at.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';

const WEB = process.env.LUMEY_WEB ?? 'http://localhost:3000';
const DATA = process.env.LUMEY_DATA_DIR ?? path.join(homedir(), '.lumey');
const { LUMEY_EMAIL: email, LUMEY_PASSWORD: password } = process.env;
if (!email || !password) { console.error('Set LUMEY_EMAIL and LUMEY_PASSWORD.'); process.exit(1); }

const near = 'const near = (a, b) => assert.ok(Math.abs(a - b) < 0.01, `${a} is not ${b}`);';
const GOALS = {
  slug: ['slug.js', 'Create a small JavaScript module slug.js that exports a function slugify(text): lower case, spaces become dashes, and anything that is not a letter, digit or dash is removed. Add tests with node:test in slug.test.js and a package.json whose test script runs node --test.',
    "assert.equal(m.slugify('Hello World'), 'hello-world'); assert.equal(m.slugify('A@#b 9'), 'ab-9'); assert.equal(m.slugify('x-Y'), 'x-y');"],
  temperature: ['temperature.js', 'Write temperature.js exporting toCelsius(f) and toFahrenheit(c), with node:test tests in temperature.test.js and a package.json with a test script.',
    `${near} near(m.toCelsius(212), 100); near(m.toCelsius(-40), -40); near(m.toFahrenheit(0), 32); near(m.toFahrenheit(37), 98.6);`],
  words: ['wordcount.js', 'Create wordcount.js that exports countWords(text) returning an object from lower case word to how often it occurs, plus tests using node:test and a package.json with a test script.',
    "assert.deepEqual({ ...m.countWords('The the cat') }, { the: 2, cat: 1 }); assert.deepEqual({ ...m.countWords('') }, {}); assert.equal(m.countWords('Hi, hi!').hi, 2);"],
  cart: ['cart.js', 'Create cart.js with a class Cart: add(name, price, quantity), remove(name) and total(). Add tests with node:test in cart.test.js, a package.json with a test script, and a README.md that explains how to use it.',
    "const c = new (m.Cart ?? m.default)(); c.add('tea', 3, 2); c.add('jam', 5, 1); assert.equal(c.total(), 11); c.remove('tea'); assert.equal(c.total(), 5);"],
  chunk: ['chunk.js', 'Create chunk.js that exports chunk(list, size): it splits a list into lists of at most size items, in order. Add tests with node:test in chunk.test.js and a package.json with a test script.',
    "const f = m.chunk ?? m.default; assert.deepEqual(f([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]); assert.deepEqual(f([], 3), []); assert.deepEqual(f(['a'], 5), [['a']]);"],
  duration: ['duration.js', 'Create duration.js that exports formatDuration(seconds): it returns text like 1h 2m 5s, leaving out parts that are zero, and 0s for zero. Add tests with node:test in duration.test.js and a package.json with a test script.',
    "const f = m.formatDuration ?? m.default; assert.equal(f(3725), '1h 2m 5s'); assert.equal(f(0), '0s'); assert.equal(f(3600), '1h'); assert.equal(f(65), '1m 5s');"],
};
/** Local models run almost without chance, so the same words give the same result. Each round says it differently. */
const WORDING = [(g) => g, (g) => `Please do this for me: ${g}`, (g) => `${g} Keep the code short and easy to read.`, (g) => `I am starting a small project. ${g}`];
const rounds = Number(process.argv[2] ?? 1);
const names = (process.argv[3] ?? Object.keys(GOALS).join(',')).split(',').filter((n) => GOALS[n]);

let token;
async function api(method, url, body, again = true) {
  const res = await fetch(`${WEB}/api/v1${url}`, { method, headers: { 'content-type': 'application/json', origin: new URL(WEB).origin, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
  if (res.status === 401 && again && token) { await signIn(); return api(method, url, body, false); } // sign-ins are short
  const json = await res.json().catch(() => ({}));
  if (res.status === 503 && method === 'GET') { await wait(5_000); return api(method, url, body, again); }
  if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${JSON.stringify(json).slice(0, 200)}`);
  return json.data ?? json;
}
async function signIn() {
  token = undefined;
  const session = await api('POST', '/auth/login', { email, password });
  token = session.accessToken ?? session.token ?? session.tokens?.accessToken;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Lumey keeps each project without a GitHub repository in a folder that ends with its id. */
function repoOf(projectId) {
  const home = path.join(DATA, 'projects');
  const dir = readdirSync(home).find((d) => d.endsWith(`-${projectId.slice(0, 8)}`));
  if (!dir) throw new Error(`No project folder in ${home}. Set LUMEY_DATA_DIR to the folder your server uses.`);
  return path.join(home, dir);
}

/** Copy the finished branch out and run the hidden check on it, in its own process. */
function grade(repo, branch, [file, , check]) {
  const dir = mkdtempSync(path.join(tmpdir(), 'lumey-bench-'));
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', maxBuffer: 1e8, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    for (const f of git('ls-tree', '-r', '-z', '--name-only', branch).split('\0').filter(Boolean)) {
      mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      writeFileSync(path.join(dir, f), git('show', `${branch}:${f}`));
    }
    writeFileSync(path.join(dir, '.check.mjs'), `import assert from 'node:assert/strict'; const m = await import('./${file}'); ${check} process.exit(0);`);
    execFileSync('node', ['.check.mjs'], { cwd: dir, timeout: 20_000, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

await signIn();
const team = (await api('GET', '/crew')).teams[0].id;
const rows = [];
for (let round = 1; round <= rounds; round++) {
  for (const name of names) {
    const project = await api('POST', '/projects', { name: `${name} ${Date.now() % 1e6}`, category: 'PLATFORM', phase: 'DEVELOPMENT' });
    const began = Date.now();
    const { id } = await api('POST', '/missions', { projectId: project.id, goal: WORDING[(round - 1) % WORDING.length](GOALS[name][1]), teamId: team });
    let m;
    let answered = 0;
    for (;;) {
      m = await api('GET', `/missions/${id}`);
      if (!['PLANNING', 'RUNNING'].includes(m.status) || Date.now() - began > 15 * 60_000) break;
      const asked = m.steps.flatMap((s) => s.runs.flatMap((r) => r.clarifications.map((c) => ({ run: r.id, id: c.id }))))[0];
      if (asked && answered++ < 3) await api('POST', `/tasks/${m.taskId}/runs/${asked.run}/clarifications/${asked.id}/answer`, { answer: 'Decide yourself and finish your part.' });
      await wait(1_500);
    }
    const finished = m.status === 'AWAITING_REVIEW';
    if (!finished && m.status !== 'BLOCKED') await api('POST', `/missions/${id}/cancel`, {});
    const row = { goal: name, round, ended: m.status, correct: grade(repoOf(project.id), `lumey/mission-${id}`, GOALS[name]), seconds: Math.round((Date.now() - began) / 1000), tokens: m.usage.tokens, fixes: m.fixRounds };
    rows.push(row);
    console.log(JSON.stringify(row));
  }
}
const n = (f) => rows.filter(f).length;
console.log(`\n${rows.length} missions. Handed over: ${n((r) => r.ended === 'AWAITING_REVIEW')}. Handed over and correct: ${n((r) => r.ended === 'AWAITING_REVIEW' && r.correct)}. Handed over but wrong: ${n((r) => r.ended === 'AWAITING_REVIEW' && !r.correct)}.`);

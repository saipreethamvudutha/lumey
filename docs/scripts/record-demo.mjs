/**
 * Film the running app for the demo video, one take at a time. Nothing is staged: the agents,
 * the model, the tests and every number are real.
 *
 *   node docs/scripts/record-demo.mjs <folder> [take ...]
 *
 * Without names it films every take in order. A take that failed can be filmed again by name;
 * the takes from "goal" to "accept" follow one mission, so film those again from "goal".
 * Each take becomes a folder of pictures and a take.json with the moments and places the film
 * needs. Settings: LUMEY_WEB, LUMEY_EMAIL, LUMEY_PASSWORD, LUMEY_BROWSER (msedge or chrome),
 * LUMEY_MODEL (a downloaded model to choose on screen), LUMEY_GOAL.
 */
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('../../', import.meta.url);
const { chromium } = createRequire(new URL('frontend/package.json', root))('@playwright/test');
const env = process.env;
const WEB = env.LUMEY_WEB ?? 'http://localhost:3000';
const [OUT, ...wanted] = process.argv.slice(2);
const GOAL = env.LUMEY_GOAL ?? 'Write price.js exporting total(prices), which adds up a list of prices, with node:test tests in price.test.js and a package.json with "type": "module" and the test script "node --test".';
const SIZE = { width: 1280, height: 720 };
const LIMIT_MS = 6 * 60_000;
if (!OUT || !env.LUMEY_EMAIL || !env.LUMEY_PASSWORD) { console.error('Give a folder, and set LUMEY_EMAIL and LUMEY_PASSWORD.'); process.exit(1); }
mkdirSync(OUT, { recursive: true });
const STATE = join(OUT, 'state.json');
const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : {};
/** Signing in again for every take would soon meet the limit on sign-ins. Delete this file when you are done: it is a live session. */
const SESSION = join(OUT, 'session.json');
const keep = (more) => { Object.assign(state, more); writeFileSync(STATE, JSON.stringify(state)); };

// Only a real window gives sharp pictures of 1920 by 1080, so size the window until the page inside it fits.
const browser = await chromium.launch({ channel: env.LUMEY_BROWSER ?? 'msedge', args: ['--force-device-scale-factor=1.5'] });
const page = await (await browser.newContext({ viewport: null, colorScheme: 'dark', ...(existsSync(SESSION) ? { storageState: SESSION } : {}) })).newPage();
{
  const win = await page.context().newCDPSession(page); const { windowId } = await win.send('Browser.getWindowForTarget');
  let [width, height] = [SIZE.width, SIZE.height];
  for (let i = 0; i < 4; i++) {
    await win.send('Browser.setWindowBounds', { windowId, bounds: { width, height } }); await page.waitForTimeout(300);
    const [w, h] = await page.evaluate(() => [innerWidth, innerHeight]); if (w === SIZE.width && h === SIZE.height) break; width += SIZE.width - w; height += SIZE.height - h;
  }
}
page.setDefaultTimeout(20_000);
// A pointer people can see. It is where the real one is. The dot in the corner keeps changing,
// because the browser may drop the last picture of a quick change until the page changes again.
await page.addInitScript(() => addEventListener('DOMContentLoaded', () => {
  const add = (html) => { const e = document.createElement('div'); e.innerHTML = html; return document.documentElement.appendChild(e); };
  const arrow = add('<svg width="26" height="26" viewBox="0 0 24 24"><path d="M4 2l15 11-7 1.2L8.6 21z" fill="#fff" stroke="#0b1220" stroke-width="1.6" stroke-linejoin="round"/></svg>');
  Object.assign(arrow.style, { position: 'fixed', left: '-40px', top: '0', zIndex: 2147483647, pointerEvents: 'none', filter: 'drop-shadow(0 2px 4px #0008)' });
  addEventListener('mousemove', (e) => { arrow.style.left = `${e.clientX - 4}px`; arrow.style.top = `${e.clientY - 2}px`; }, true);
  addEventListener('mousedown', (e) => {
    const ring = add(''); Object.assign(ring.style, { position: 'fixed', left: `${e.clientX - 22}px`, top: `${e.clientY - 22}px`, width: '44px', height: '44px', borderRadius: '50%', border: '3px solid #7aa2ff', zIndex: 2147483646, pointerEvents: 'none' });
    ring.animate([{ transform: 'scale(.3)', opacity: 1 }, { transform: 'scale(1.2)', opacity: 0 }], 450).onfinish = () => ring.remove();
  }, true);
  const dot = add(''); Object.assign(dot.style, { position: 'fixed', right: '0', bottom: '0', width: '1px', height: '1px', background: '#111827', zIndex: 9999, pointerEvents: 'none' });
  let on = false; setInterval(() => { on = !on; dot.style.opacity = on ? '1' : '.5'; }, 50);
}));
const cdp = await page.context().newCDPSession(page);
let take = null;
cdp.on('Page.screencastFrame', (f) => {
  cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => undefined);
  if (!take) return;
  writeFileSync(join(take.dir, `${take.frames.length}.jpg`), Buffer.from(f.data, 'base64'));
  take.frames.push(f.metadata.timestamp * 1000);
});

const hold = (ms) => page.waitForTimeout(ms);
const now = () => Date.now();
/** Remember this moment, and if a place is given, where the camera should look. */
const mark = async (name, ...places) => {
  const boxes = (await Promise.all(places.map((p) => p.boundingBox().catch(() => null)))).filter(Boolean);
  const box = boxes.length ? [Math.min(...boxes.map((b) => b.x)), Math.min(...boxes.map((b) => b.y)), Math.max(...boxes.map((b) => b.x + b.width)), Math.max(...boxes.map((b) => b.y + b.height))] : null;
  take.marks[name] = { at: now(), box };
};
let mouse = [640, 400];
const go = async (x, y) => { const [a, b] = mouse; for (let i = 1; i <= 22; i++) { const k = 1 - (1 - i / 22) ** 3; await page.mouse.move(a + (x - a) * k, b + (y - b) * k); await hold(12); } mouse = [x, y]; };
const scrollTo = async (what, block = 'center') => { await what.evaluate((e, b) => e.scrollIntoView({ behavior: 'smooth', block: b }), block); await hold(850); };
const point = async (what) => { const b = await what.boundingBox(); if (b) await go(b.x + Math.min(b.width / 2, 160), b.y + b.height / 2); };
const click = async (what) => {
  const b = await what.boundingBox(); if (!b || b.y < 60 || b.y + b.height > SIZE.height - 20) await scrollTo(what);
  await point(what); await hold(150); await what.click();
};
const type = async (box, text, delay = 18) => { await click(box); await box.pressSequentially(text, { delay }); };
const panel = (title) => page.locator('section').filter({ has: page.getByRole('heading', { name: title }) }).last();
const mission = async () => { await page.goto(`${WEB}/missions/${state.mission}`); await page.getByRole('heading', { name: 'Steps' }).waitFor(); };
const CARD = env.LUMEY_CARD ?? 'Show the currency next to each price';
const CARD_AT = '[data-task-id]';
/** Open the board of the Storefront project, with all five columns in view. */
const onBoard = async () => {
  if (state.project) await page.goto(`${WEB}/projects/${state.project}`);
  else { await page.goto(`${WEB}/projects`); await page.getByRole('heading', { name: 'Storefront' }).first().click(); await page.waitForURL(/projects\/[\w-]{36}/); }
  const project = /projects\/([\w-]+)/.exec(page.url())[1]; const card = page.locator(CARD_AT).filter({ hasText: CARD }).first(); await card.waitFor();
  const narrow = page.getByRole('button', { name: 'Collapse sidebar' }); if (await narrow.isVisible()) await narrow.click();
  await page.getByTitle('Compact view').click(); await page.locator(CARD_AT).first().evaluate((e) => { const top = e.getBoundingClientRect().top + scrollY; scrollTo({ top: top - 120 }); }); await hold(400);
  return { project, card };
};
const badge = (words) => page.getByText(words).first();
/** Wait until the team is done, answering a question the way an owner would. */
const finish = async () => {
  const from = now(); const done = page.locator('header').filter({ has: page.getByRole('heading', { level: 1 }) }).getByText(/^(Ready for your review|Needs your help)$/).first(); const question = page.getByLabel('Your answer').first();
  for (let quiet = 0; quiet < 8;) {
    quiet = (await done.isVisible()) && !(await question.isVisible()) ? quiet + 1 : 0;
    if (now() - from > LIMIT_MS) throw new Error('The team took too long to film.');
    if (await question.isVisible()) { await question.fill('Decide yourself and finish your part.'); await page.keyboard.press('Enter'); }
    await hold(500);
  }
  const how = await done.innerText();
  if (how !== 'Ready for your review') throw new Error(`The team stopped: ${await page.getByText('The team is stuck.').locator('..').innerText()}`);
};

const takes = {
  async models() {
    await page.goto(`${WEB}/models`); await page.getByText('Models on this computer').waitFor({ timeout: 60_000 }); await roll();
    const card = page.locator('section[aria-labelledby=local-setup]'); await scrollTo(card, 'center');
    await mark('fit', card.getByText('Installed', { exact: true })); await hold(3_000);
    if (env.LUMEY_MODEL) { const use = page.locator('li').filter({ hasText: env.LUMEY_MODEL }).getByRole('button', { name: 'Use', exact: true }).last(); if (await use.isVisible()) await click(use); await hold(2_500); }
    await mark('end');
  },
  async team() {
    await page.goto(`${WEB}/crew`); await page.getByRole('region', { name: 'Agents' }).waitFor(); await hold(800); await roll();
    await mark('crew', page.getByRole('region', { name: 'Agents' })); await hold(5_500);
    await click(page.getByRole('region', { name: 'Agents' }).getByRole('button', { name: /^Byte/ }));
    const box = page.getByRole('dialog'); await box.waitFor(); await hold(500);
    await mark('agent', box); await hold(3_000);
    const who = box.getByText(/oversees|overseen|overseer/i).first(); if (await who.isVisible()) { await scrollTo(who); await point(who); }
    await mark('overseer', who); await hold(4_000); await mark('end');
  },
  async goal() {
    await page.goto(`${WEB}/crew`); await page.locator('#goal').waitFor(); await hold(600); await roll();
    await scrollTo(page.locator('#goal')); const form = page.locator('form').filter({ has: page.locator('#goal') });
    await mark('form', form); await type(page.locator('#goal'), GOAL, 9);
    await page.getByLabel('Project', { exact: true }).selectOption({ label: 'Storefront' }).catch(async () => {
      await page.getByLabel('Project', { exact: true }).selectOption({ label: await page.getByLabel('Project', { exact: true }).locator('option').filter({ hasText: /new project/i }).innerText() });
      await type(page.getByLabel('Name of the new project'), 'Storefront');
    });
    await page.getByLabel('Team', { exact: true }).selectOption({ label: 'Checkout' }); await hold(900);
    await click(page.getByRole('button', { name: 'Start', exact: true })); await page.waitForURL(/missions\//);
    keep({ mission: page.url().split('/').pop() });
    // Go on filming: the work itself.
    await page.getByRole('heading', { name: 'Steps' }).waitFor(); await mark('started'); await go(1180, 640);
    // The message is written while the plan is made, and sent when the one who writes the code starts.
    const chat = page.getByLabel('Your message'); const coder = page.locator('li').filter({ hasText: 'Build' }).filter({ hasText: /price\.js/ }).first();
    await hold(4_000); await scrollTo(chat); await mark('chat', panel('Conversation')); await type(chat, 'Please round the total to two decimals with Math.round.', 22);
    await coder.filter({ hasText: 'Working' }).waitFor({ timeout: 180_000 }); await mark('building');
    const who = /(Byte|Dotty|Glitch|Bloop) · Build/.exec(await coder.innerText())?.[1]; await page.getByLabel('Who should read it').selectOption({ label: `To ${who}` });
    await click(page.getByRole('button', { name: 'Send', exact: true })); await mark('sent', panel('Conversation'));
    await page.getByText(/read this/).filter({ hasNotText: 'did not' }).first().waitFor({ timeout: 180_000 }).catch(() => { throw new Error('Nobody read the message.'); });
    await mark('read', panel('Conversation'));
    await page.waitForFunction(() => document.querySelectorAll('[aria-label="Your message"]').length === 0 || [...document.querySelectorAll('h2')].find((h) => h.textContent === 'Conversation')?.parentElement?.querySelectorAll('ul > li.flex.gap-2\\.5').length > 1, null, { timeout: 120_000 }).catch(() => undefined);
    await hold(600); await mark('answer', panel('Conversation')); await hold(4_000);
    await page.evaluate(() => scrollTo({ top: 0, behavior: 'smooth' })); await mark('back'); await finish(); await mark('ready'); await hold(1_000); await mark('end');
  },
  async proof() {
    await mission(); await hold(800); await roll();
    const decision = page.getByText('Your decision').locator('..'); await scrollTo(decision); await mark('decision', decision); await hold(2_500);
    const tests = panel(/^Tests/); await scrollTo(tests); await point(tests.getByRole('heading')); await mark('tests', tests); await hold(3_500);
    const review = page.locator('li').filter({ hasText: 'Review' }).filter({ hasText: /Approved|changes|verdict/ }).last(); await scrollTo(review); await point(review); await mark('review', review); await hold(3_500); await mark('end');
  },
  async comment() {
    await mission(); await hold(800); await roll();
    const changes = panel(/^Changes/); const file = changes.locator('div').filter({ has: page.getByRole('button', { name: /price\.js/ }) }).last();
    const line = changes.locator('div.group').filter({ hasText: /function total|total\s*=|total\(/ }).first(); await scrollTo(line); await mark('code', file);
    const b = await line.boundingBox(); await go(b.x + 28, b.y + b.height / 2); await hold(400); await line.getByRole('button').click();
    const box = changes.getByPlaceholder('What should be different here?'); await box.waitFor(); await mark('write', file);
    await type(box, 'Add a check here: if prices is not an array, throw a TypeError.', 22); await click(changes.getByRole('button', { name: 'Add comment' })); await hold(1_300);
    const ask = page.getByRole('button', { name: /^Ask for changes/ }); await scrollTo(ask); await mark('ask', ask.locator('../..')); await click(ask); await mark('sent');
    await badge('Ready for your review').waitFor({ state: 'hidden' }); await hold(2_500); await finish(); await mark('ready');
    const fixed = changes.locator('div.group').filter({ hasText: 'TypeError' }).first(); if (!(await fixed.isVisible().catch(() => false))) throw new Error('The team did not add the check.');
    await scrollTo(fixed); await point(fixed); await mark('fixed', file); await hold(5_000); await mark('end');
  },
  async takeover() {
    await mission(); await hold(800); await roll(); await mark('start');
    await click(page.getByRole('button', { name: 'Take over', exact: true }).first()); await hold(1_200); await click(page.getByRole('dialog').getByRole('button', { name: 'Take over' }));
    const area = page.getByRole('region', { name: 'Taken over' }); await area.getByText('Or change files right here').waitFor({ timeout: 60_000 }); await mark('mine', area); await hold(1_800);
    await click(area.getByText('Or change files right here')); await click(area.getByRole('list', { name: 'Files' }).getByRole('button', { name: /^price\.js/ }));
    const text = area.getByLabel(/^Contents of/); await text.waitFor(); const old = await text.inputValue(); await scrollTo(text); await mark('edit', text); await hold(700);
    const cjs = /module\.exports|exports\./.test(old);
    const mine = `// Adds up in whole cents, so 0.1 + 0.2 is exactly 0.3.\n${cjs ? '' : 'export '}function total(prices) {\n  if (!Array.isArray(prices)) throw new TypeError('prices must be an array');\n  const cents = prices.reduce((sum, price) => sum + Math.round(price * 100), 0);\n  return cents / 100;\n}\n${cjs ? '\nmodule.exports = { total };\n' : ''}`;
    await point(text); await text.click(); await page.keyboard.press('Control+A'); await hold(250); await text.pressSequentially(mine, { delay: 11 }); await hold(500);
    await click(area.getByRole('button', { name: 'Save file' })); await hold(1_000);
    const note = area.getByPlaceholder(/I rewrote/); await mark('note', note.locator('..')); await type(note, 'I made it add up in whole cents. Please add a test that 0.1 + 0.2 gives 0.3.', 20);
    await hold(500); await click(area.getByRole('button', { name: 'Hand back to the team' })); await mark('back'); await area.waitFor({ state: 'hidden', timeout: 60_000 }); await hold(2_000);
    await finish(); await mark('ready');
    const added = panel(/^Changes/).locator('div.group').filter({ hasText: /0\.1.*0\.2|0\.3/ }).last(); if (!(await added.isVisible().catch(() => false))) throw new Error('The team did not add the test.');
    await scrollTo(added); await point(added); await mark('added', added); await hold(4_500); await mark('end');
  },
  async accept() {
    await mission(); await hold(800); await roll(); const yes = page.getByRole('button', { name: /^Accept/ }); await scrollTo(yes);
    await mark('decision', yes.locator('../..')); await hold(1_500); await click(yes); await badge(/^Accepted$/).waitFor({ timeout: 30_000 }); await page.evaluate(() => scrollTo({ top: 0, behavior: 'smooth' })); await mark('accepted'); await hold(4_000); await mark('end');
  },
  // The board: a card for an agent, from the first look to Done. It needs a project called Storefront
  // with the card CARD given to Byte, whose text asks it to check something with a person first.
  async board() {
    const { project, card } = await onBoard(); await hold(900); await roll();
    await mark('board'); await go(420, 420); await hold(1_600); await go(880, 430); await hold(1_800);
    await mark('card', card); await card.hover(); await point(card); await hold(1_800);
    await click(card.getByRole('button', { name: 'Run this task with an agent' })); await mark('run', card);
    const moved = page.locator(`${CARD_AT}[data-task-status=IN_PROGRESS]`).filter({ hasText: CARD }); await moved.waitFor({ timeout: 60_000 }); await hold(500); await mark('moved', moved);
    await moved.getByTitle('Open run drawer').filter({ hasText: 'Needs input' }).waitFor({ timeout: 120_000 }); await point(moved); await mark('asks', moved); await hold(2_500);
    await click(moved.getByTitle('Open run drawer')); const run = page.getByRole('dialog', { name: 'Run detail' }); await run.waitFor(); await hold(700); await mark('steps', run); await hold(2_500); await mark('stepsend');
    await page.goto(`${WEB}/agent-inbox`); const question = page.getByPlaceholder('Type your answer…').first(); await question.waitFor(); await hold(500);
    await mark('question', question.locator('../..')); await hold(1_200); await type(question, 'Euros, so EUR.', 40); await hold(400);
    await click(page.getByRole('button', { name: 'Send answer' }).first()); await mark('answered'); await hold(700);
    await onBoard(); await mark('back');
    const ready = page.locator(`${CARD_AT}[data-task-status=IN_REVIEW]`).filter({ hasText: CARD }); await ready.waitFor({ timeout: 90_000 }); await hold(400); await point(ready); await mark('review', ready); await hold(3_500); await mark('end');
    keep({ project, card: await ready.getAttribute('data-task-id') });
    await ready.click(); await page.getByText('Acceptance criteria').first().waitFor(); const text = await page.evaluate(() => document.body.innerText); if (/still FAILED/.test(text)) throw new Error('The tests do not pass.');
  },
  async done() {
    await page.goto(`${WEB}/projects/${state.project}/tasks/${state.card}`); const checks = page.locator('section, div').filter({ has: page.getByText('Required to mark Done') }).filter({ has: page.getByRole('checkbox') }).last(); await checks.waitFor(); await hold(800); await roll();
    await scrollTo(checks); await mark('checks', checks); await hold(700); const boxes = checks.getByRole('checkbox'); for (let i = 0; i < await boxes.count(); i++) { await point(boxes.nth(i)); await boxes.nth(i).click(); await hold(450); }
    const yes = page.getByRole('button', { name: 'Approve', exact: true }).first(); await scrollTo(yes); await mark('approve', yes.locator('../..')); await hold(700); await click(yes); await hold(500); await click(page.getByRole('button', { name: 'Confirm approve' })); await hold(1_200); await mark('approved');
    await onBoard(); const end = page.locator(`${CARD_AT}[data-task-status=DONE]`).filter({ hasText: CARD }); await end.waitFor({ timeout: 20_000 }); await hold(500); await point(end); await mark('done', end); await hold(2_800); await mark('doneend');
    await page.goto(`${WEB}/moves`); const log = page.locator('main li').filter({ hasText: CARD }); await log.first().waitFor(); await hold(500); await mark('log', log.first(), log.nth(2)); await point(log.first()); await hold(4_500); await mark('end');
  },
  async learn() {
    await page.goto(`${WEB}/skills`); const list = page.getByRole('region', { name: 'Learned from your corrections' }); await list.waitFor(); await hold(600); await roll();
    const one = list.locator('li.rounded-xl').first(); await scrollTo(one, 'start'); await page.evaluate(() => scrollBy({ top: -80, behavior: 'smooth' })); await hold(500); await mark('draft', one); await hold(4_500);
    await click(one.getByRole('button', { name: /^Teach/ })); await hold(3_000); await mark('end');
  },
  async away() {
    await page.goto(`${WEB}/away`); await page.getByText('Agent by agent').waitFor(); await hold(600); await roll(); await mark('top'); await go(700, 420); await hold(3_500);
    for (const [i, name] of ['Missions', 'Agent by agent', 'Cards they moved'].entries()) { const h = page.getByRole('heading', { name, exact: true }); if (await h.isVisible()) { await scrollTo(h, 'start'); await mark(`part${i}`); await hold(2_200); } }
    await mark('end');
  },
  async gateway() {
    await page.goto(`${WEB}/gateway`); const h = page.getByRole('heading', { name: 'Limits', exact: true }); await h.waitFor(); await hold(600); await roll(); await mark('top'); await go(760, 300); await hold(2_500);
    await scrollTo(h.locator('../..')); await mark('limits', h.locator('../..')); await hold(3_500);
    const used = page.getByRole('heading', { name: 'Who used what' }).locator('../..'); await click(used.getByLabel('Group by')); await used.getByLabel('Group by').selectOption('AGENT'); await scrollTo(used); await mark('used', used); await hold(4_000); await mark('end');
  },
  async alerts() {
    await page.goto(`${WEB}/connections`); const h = page.locator('section[aria-labelledby=alerts]'); await h.waitFor(); await hold(600); await scrollTo(h, 'start'); await roll(); await mark('alerts', h); await go(720, 380); await hold(5_000); await mark('end');
  },
  async guard() {
    await page.goto(`${WEB}/governance`); await page.getByText(/^Policy/).first().waitFor(); await hold(800); await roll(); await mark('policy'); await click(page.getByRole('button', { name: 'Byte', exact: true })); await hold(5_000); await mark('end');
  },
};

let roll;
await page.goto(`${WEB}/crew`); await page.locator('#goal, input[type=email]').first().waitFor();
if (page.url().includes('login')) {
  await page.fill('input[type=email]', env.LUMEY_EMAIL); await page.fill('input[type=password]', env.LUMEY_PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click(); await page.waitForURL((u) => !u.pathname.includes('login'));
}
const leave = async (code) => { await page.context().storageState({ path: SESSION }); await browser.close(); process.exit(code); };
for (const name of wanted.length ? wanted : Object.keys(takes)) {
  const next = { dir: join(OUT, name), frames: [], marks: {} };
  rmSync(next.dir, { recursive: true, force: true }); mkdirSync(next.dir, { recursive: true });
  roll = async () => { take = next; await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: SIZE.width * 1.5, maxHeight: SIZE.height * 1.5 }); await hold(300); };
  try { await takes[name](); } catch (e) { await page.screenshot({ path: join(OUT, `${name}-failed.png`) }).catch(() => undefined); console.error(`${name}: ${e.message}`); await leave(2); }
  await cdp.send('Page.stopScreencast'); take = null;
  const zero = next.frames[0];
  writeFileSync(join(next.dir, 'take.json'), JSON.stringify({ size: SIZE, frames: next.frames.map((t) => Math.round(t - zero)), marks: Object.fromEntries(Object.entries(next.marks).map(([k, m]) => [k, { at: Math.round(m.at - zero), box: m.box }])) }));
  console.log(`${name}: ${next.frames.length} pictures, ${((next.frames.at(-1) - zero) / 1000).toFixed(0)} s`);
}
await leave(0);

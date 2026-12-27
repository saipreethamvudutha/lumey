/**
 * Record the demo video from the running app. Nothing is staged: the mission is real and
 * runs on the model you connected. Waiting is shown faster, and the caption says so.
 *
 *   npm start                                   (or the two dev servers)
 *   node docs/scripts/record-demo.mjs out.webm
 *
 * Settings: LUMEY_WEB (address), LUMEY_EMAIL, LUMEY_PASSWORD, LUMEY_BROWSER (msedge or chrome,
 * a browser that is already installed), LUMEY_GOAL, LUMEY_MODEL (a downloaded model to choose).
 */
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';

const root = new URL('../../', import.meta.url);
const { chromium } = createRequire(new URL('frontend/package.json', root))('@playwright/test');
const env = process.env;
const WEB = env.LUMEY_WEB ?? 'http://localhost:3000';
const OUT = process.argv[2] ?? 'lumey-demo.webm';
const GOAL = env.LUMEY_GOAL ?? 'Write temperature.js exporting toCelsius(f) and toFahrenheit(c), with node:test tests in temperature.test.js and a package.json with a test script.';
const SIZE = { width: 1280, height: 720 };
const [WAIT_TARGET_MS, MISSION_LIMIT_MS] = [32_000, 8 * 60_000];
if (!env.LUMEY_EMAIL || !env.LUMEY_PASSWORD) { console.error('Set LUMEY_EMAIL and LUMEY_PASSWORD.'); process.exit(1); }

const browser = await chromium.launch({ channel: env.LUMEY_BROWSER ?? 'msedge' });
const page = await (await browser.newContext({ viewport: SIZE })).newPage();

// The browser may drop the last picture of a quick change and send no other until the page
// changes again. One dot of one pixel that keeps changing makes sure the next picture comes.
await page.addInitScript(() => addEventListener('DOMContentLoaded', () => {
  const dot = document.body.appendChild(document.createElement('i'));
  Object.assign(dot.style, { position: 'fixed', right: '0', bottom: '0', width: '1px', height: '1px', background: '#111827', zIndex: '9999', pointerEvents: 'none' });
  let on = false; setInterval(() => { on = !on; dot.style.opacity = on ? '1' : '.5'; }, 100);
}));

// 1. Film. The browser sends a picture whenever the page changes.
const frames = [];
const scenes = [];
const cdp = await page.context().newCDPSession(page);
cdp.on('Page.screencastFrame', (f) => {
  frames.push({ at: f.metadata.timestamp ? f.metadata.timestamp * 1000 : Date.now(), data: f.data }); // when it was drawn, not when it arrived
  cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => undefined);
});
const scene = (caption, { fast = false } = {}) => scenes.push({ at: Date.now(), caption, fast });
const hold = (ms) => page.waitForTimeout(ms);
const type = async (box, text) => { await box.click(); await box.pressSequentially(text, { delay: 14 }); };
/** Move around the way a person does. A reload would show loading screens. */
const open = async (name) => { await page.locator('aside, nav').getByRole('link', { name, exact: true }).first().click(); await hold(900); };
const stamp = new Date().toTimeString().slice(0, 5).replace(':', '');

await page.goto(`${WEB}/login`);
await page.getByRole('button', { name: 'Sign In' }).waitFor();
await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 80, maxWidth: SIZE.width, maxHeight: SIZE.height });
scene('Lumey: an AI engineering team that lives on your computer');
await hold(4_000);
await page.fill('input[type=email]', env.LUMEY_EMAIL);
await page.fill('input[type=password]', env.LUMEY_PASSWORD);
await page.getByRole('button', { name: 'Sign In' }).click();
await page.waitForURL(/crew/);
scene('Meet the Lumeys. What they do on screen is what they are really doing');
await hold(5_000);

await open('Models');
await page.getByText('Models on this computer').scrollIntoViewIfNeeded();
scene('Lumey reads your hardware and suggests local models that fit');
await hold(4_000);
if (env.LUMEY_MODEL) { // choose one that is already on this computer
  const row = page.locator('li').filter({ hasText: env.LUMEY_MODEL }).filter({ has: page.getByRole('button', { name: 'Use', exact: true }) }).last();
  if (await row.isVisible()) await row.getByRole('button', { name: 'Use', exact: true }).click();
}
await hold(3_500);

await open('Connections');
scene('Connect any MCP server. This one is a small program on this computer');
await page.getByRole('button', { name: /add/i }).first().click();
const form = page.getByRole('dialog');
await type(form.getByLabel('Name', { exact: false }).first(), `House rules ${stamp}`);
await type(form.getByLabel('Program', { exact: false }), 'node');
await type(form.getByLabel('Arguments', { exact: false }), '../examples/mcp-notes/server.mjs');
await hold(700);
await form.getByRole('button', { name: /^(add|save|connect)/i }).last().click();
await page.getByText('get_rule').last().waitFor({ timeout: 30_000 });
scene('Its tools are found. Agents need your permission, and every call asks first');
await page.getByText('get_rule').last().scrollIntoViewIfNeeded();
await hold(6_000);

await open('Your team');
await page.getByRole('button', { name: 'New team' }).scrollIntoViewIfNeeded();
scene('Put a team together');
await page.getByRole('button', { name: 'New team' }).click();
const team = page.getByRole('dialog');
await type(team.getByLabel('Team name', { exact: false }), `Builders ${stamp}`);
for (const who of ['Bloop', 'Byte', 'Dotty', 'Glitch', 'Bonk']) { await team.getByRole('button', { name: new RegExp(`^${who},`) }).click(); await hold(350); }
await hold(900);
await team.getByRole('button', { name: 'Save team' }).click();
await team.waitFor({ state: 'hidden' });

scene('Give them a real goal in a new project');
await page.locator('#goal').scrollIntoViewIfNeeded();
await type(page.locator('#goal'), GOAL);
await page.getByLabel('Project', { exact: true }).selectOption({ label: await page.getByLabel('Project', { exact: true }).locator('option').filter({ hasText: /new project/i }).innerText() });
await type(page.getByLabel('Name of the new project'), `Demo ${stamp}`);
await page.getByLabel('Team', { exact: true }).selectOption({ label: `Builders ${stamp}` });
await hold(1_200);
await page.getByRole('button', { name: 'Start', exact: true }).click();
await page.waitForURL(/missions/);

scene('Real agents on a local model: plan, build, test, fix, review', { fast: true });
const started = Date.now();
const ended = page.getByText(/^(Ready for your review|Needs your help)$/).first();
const question = page.getByLabel('Your answer').first();
for (let quiet = 0; quiet < 6;) { // an agent with a question also says "Needs your help": wait until it is really over
  quiet = (await ended.isVisible()) && !(await question.isVisible()) ? quiet + 1 : 0;
  if (Date.now() - started > MISSION_LIMIT_MS) throw new Error('The mission took too long to film.');
  if (await question.isVisible()) { await question.fill('Decide yourself and finish your part.'); await page.keyboard.press('Enter'); await hold(1_500); }
  await hold(500);
}
const result = await ended.innerText();
console.log(`The mission ended as "${result}" after ${Math.round((Date.now() - started) / 1000)} s.`);
if (result !== 'Ready for your review') { await browser.close(); console.error('It did not reach review, so there is nothing to show. Run this again, or use a larger model.'); process.exit(2); }

scene('Lumey ran the tests itself, and an agent who wrote none of it reviewed it');
await hold(5_000);
await page.mouse.move(700, 500);
for (let i = 0; i < 6; i++) { await page.mouse.wheel(0, 260); await hold(1_500); }
scene('Nothing reaches your main branch until you accept it');
const accept = page.getByRole('button', { name: /^Accept/ });
await accept.scrollIntoViewIfNeeded(); await hold(2_500); await accept.click();
await page.getByText('Accepted', { exact: true }).first().waitFor({ timeout: 30_000 }); await hold(3_500);

await open('Observability');
scene('Speed, tokens and failures are measured, never made up');
await hold(6_000);
await open('Your team');
await page.getByRole('button', { name: /^Byte/ }).first().click();
scene('Each agent has its own tools and limits, enforced by code');
await hold(5_000);
await page.keyboard.press('Escape');
scene('Open source. Local first. Your team, on your computer.');
await hold(4_000);
const end = Date.now();
await cdp.send('Page.stopScreencast');

// 2. Cut: every scene plays at its real speed, except the wait.
const cuts = scenes.map((s, i) => {
  const until = scenes[i + 1]?.at ?? end;
  const speed = s.fast ? Math.max(1, (until - s.at) / WAIT_TARGET_MS) : 1;
  return { from: s.at, until, speed, caption: speed > 1.05 ? `${s.caption} (${speed.toFixed(1)}× speed)` : s.caption };
});
const total = cuts.reduce((n, c) => n + (c.until - c.from) / c.speed, 0);
console.log(`Encoding ${Math.round(total / 1000)} s from ${frames.length} pictures.`);

// 3. Encode with the browser's own recorder, so no video tool is needed.
const studio = await (await browser.newContext({ viewport: SIZE })).newPage();
await studio.exposeFunction('frame', (i) => frames[i]?.data);
await studio.setContent(`<body style="margin:0"><canvas width="${SIZE.width}" height="${SIZE.height}"></canvas>`);
const video = await studio.evaluate(async ({ cuts, times }) => {
  const canvas = document.querySelector('canvas'); const g = canvas.getContext('2d');
  const load = async (i) => { const bytes = Uint8Array.from(atob(await window.frame(i)), (c) => c.charCodeAt(0)); return createImageBitmap(new Blob([bytes], { type: 'image/jpeg' })); };
  const type = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8'].find((t) => MediaRecorder.isTypeSupported(t));
  const recorder = new MediaRecorder(canvas.captureStream(30), { mimeType: type, videoBitsPerSecond: 3_500_000 });
  const parts = []; recorder.ondataavailable = (e) => parts.push(e.data);
  let picture = await load(0); let shown = 0; let busy = false;
  const want = (at) => { let [lo, hi] = [0, times.length - 1]; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (times[mid] <= at) lo = mid; else hi = mid - 1; } return lo; };
  recorder.start(1000);
  for (const cut of cuts) {
    const begin = performance.now(); const long = (cut.until - cut.from) / cut.speed;
    for (let t = 0; t < long; t = performance.now() - begin) {
      const i = want(cut.from + t * cut.speed);
      if (i !== shown && !busy) { busy = true; load(i).then((p) => { picture.close(); picture = p; shown = i; }).finally(() => { busy = false; }); }
      g.drawImage(picture, 0, 0, canvas.width, canvas.height);
      g.font = '600 22px "Segoe UI", system-ui, sans-serif';
      const w = g.measureText(cut.caption).width + 44; const x = (canvas.width - w) / 2; const y = canvas.height - 66;
      g.fillStyle = 'rgba(11,18,32,.88)'; g.beginPath(); g.roundRect(x, y, w, 44, 12); g.fill();
      g.fillStyle = '#fff'; g.textBaseline = 'middle'; g.fillText(cut.caption, x + 22, y + 23);
      await new Promise(requestAnimationFrame);
    }
  }
  await new Promise((done) => { recorder.onstop = done; recorder.stop(); });
  const bytes = new Uint8Array(await new Blob(parts).arrayBuffer()); let s = '';
  for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(s);
}, { cuts, times: frames.sort((a, b) => a.at - b.at).map((f) => f.at) });
writeFileSync(OUT, Buffer.from(video, 'base64'));
console.log(`Saved ${OUT}`);
await browser.close();

/**
 * Take the pictures used in the docs from the running app.
 *
 *   node docs/scripts/capture-images.mjs
 *
 * Settings: LUMEY_WEB, LUMEY_EMAIL, LUMEY_PASSWORD, LUMEY_BROWSER (msedge or chrome),
 * and LUMEY_MISSION, a mission to photograph while it runs or after it ended.
 */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = new URL('../../', import.meta.url);
const { chromium } = createRequire(new URL('frontend/package.json', root))('@playwright/test');
const env = process.env;
const WEB = env.LUMEY_WEB ?? 'http://localhost:3000';
if (!env.LUMEY_EMAIL || !env.LUMEY_PASSWORD) { console.error('Set LUMEY_EMAIL and LUMEY_PASSWORD.'); process.exit(1); }

const browser = await chromium.launch({ channel: env.LUMEY_BROWSER ?? 'msedge' });
const page = await (await browser.newContext({ viewport: { width: 1360, height: 850 }, reducedMotion: 'reduce' })).newPage();
await page.goto(`${WEB}/login`);
await page.fill('input[type=email]', env.LUMEY_EMAIL);
await page.fill('input[type=password]', env.LUMEY_PASSWORD);
await page.getByRole('button', { name: 'Sign In' }).click();
await page.waitForURL(/crew/);

const shots = [['crew', '/crew'], ['models', '/models'], ['fleet', '/fleet']];
if (env.LUMEY_MISSION) shots.push(['mission', `/missions/${env.LUMEY_MISSION}`]);
for (const [name, path] of shots) {
  await page.goto(`${WEB}${path}`);
  await page.waitForTimeout(3_000);
  await page.screenshot({ path: fileURLToPath(new URL(`docs/modules/images/${name}.png`, root)) });
  console.log(`saved ${name}.png`);
}
await browser.close();

/**
 * Save the Lumeys as files, drawn by the same code the app uses.
 *
 *   node docs/scripts/export-lumeys.mjs
 *
 * Writes docs/brand/lumeys: a moving SVG for every character and state, a large PNG of each
 * character, and one sheet with all of them. LUMEY_BROWSER is msedge (default) or chrome.
 */
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const path = (p) => fileURLToPath(new URL(`../../${p}`, import.meta.url));
const need = createRequire(path('frontend/package.json'));
const { chromium } = need('@playwright/test');
const { build } = createRequire(need.resolve('vite'))('esbuild');

const bundle = path('frontend/node_modules/.lumeys-export.cjs');
mkdirSync(path('frontend/node_modules'), { recursive: true });
await build({
  stdin: {
    contents: `
      export { LUMEYS } from '../backend/src/modules/team/lumeys';
      export { STATE_LABEL } from '@/components/crew/Lumey';
      import { Lumey } from '@/components/crew/Lumey';
      import { createElement } from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      export const draw = (props) => renderToStaticMarkup(createElement(Lumey, props));`,
    resolveDir: path('frontend'), loader: 'tsx',
  },
  bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', outfile: bundle, logLevel: 'error',
  alias: { '@': path('frontend/src') }, loader: { '.css': 'empty' },
});
globalThis.localStorage ??= { getItem: () => null, setItem() {} };
const { LUMEYS, STATE_LABEL, draw } = createRequire(import.meta.url)(bundle);
rmSync(bundle, { force: true });

const css = readFileSync(path('frontend/src/components/crew/lumeys.css'), 'utf8').replace(/\r/g, '');
const states = Object.keys(STATE_LABEL);
const out = 'docs/brand/lumeys';
rmSync(path(`${out}/svg`), { recursive: true, force: true });
mkdirSync(path(`${out}/png`), { recursive: true });

const plain = (l, state) => draw({ character: l.slug, color: l.color, name: l.name, state, size: 568 })
  .replace(/clipPath id="[^"]*"/, `clipPath id="face-${l.slug}-${state}"`)
  .replace(/clip-path="url\([^)]*\)"/, `clip-path="url(#face-${l.slug}-${state})"`);
for (const l of LUMEYS) {
  mkdirSync(path(`${out}/svg/${l.slug}`), { recursive: true });
  for (const state of states) {
    const svg = plain(l, state).replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" ')
      .replace(/(<svg[^>]*>)/, `$1<title>${l.name}: ${STATE_LABEL[state]}</title><style>\n${css}</style>`);
    writeFileSync(path(`${out}/svg/${l.slug}/${state}.svg`), `${svg}\n`);
  }
}

const browser = await chromium.launch({ channel: process.env.LUMEY_BROWSER ?? 'msedge' });
const page = await (await browser.newContext({ viewport: { width: 1420, height: 1320 }, reducedMotion: 'reduce' })).newPage();
const show = (body, style = '') => page.setContent(`<style>${css} body{margin:0;${style}} svg{display:block}</style>${body}`);
for (const l of LUMEYS) {
  await show(plain(l, 'idle'), 'width:1420px;height:1320px');
  await page.addStyleTag({ content: 'svg{width:1420px;height:1320px}' });
  await page.screenshot({ path: path(`${out}/png/${l.slug}.png`), omitBackground: true });
}
await page.setViewportSize({ width: 1600, height: 1000 });
await show(`<table><tr><th></th>${states.map((s) => `<th>${STATE_LABEL[s]}</th>`).join('')}</tr>${LUMEYS.map((l) =>
  `<tr><td class="n">${l.name}<small>${l.title}</small></td>${states.map((s) => `<td>${plain(l, s)}</td>`).join('')}</tr>`).join('')}</table>`,
'background:#f6f8fc;color:#161d33;font:600 15px "Segoe UI",system-ui,sans-serif');
await page.addStyleTag({ content: 'table{border-spacing:0;padding:28px}th{padding:0 0 12px;font-weight:600}td{padding:9px 10px}td svg{width:120px;height:112px}.n{font-size:20px;min-width:150px}small{display:block;font-size:13px;font-weight:400;color:#51607f}' });
await page.locator('table').screenshot({ path: path(`${out}/sheet.png`) });
await browser.close();
console.log(`Saved ${LUMEYS.length * states.length} SVG and ${LUMEYS.length + 1} PNG files in ${out}`);

// Is a freshly started Lumey usable? Waits for it, opens the page, and signs in with the
// password that the install printed. Used by .github/workflows/install.yml.
//   node scripts/install-check.mjs <email> <file with the install output> [url]
import { readFileSync } from 'node:fs';

const [email, log, url = 'http://localhost:3000'] = process.argv.slice(2);
const password = /password:\s+(\S+)/.exec(readFileSync(log, 'utf8'))?.[1];
if (!password) throw new Error(`No password in ${log}`);

const call = (path, options) => fetch(url + path, { signal: AbortSignal.timeout(10_000), ...options });
const must = async (what, res) => {
  if (!res.ok) throw new Error(`${what}: ${res.status} ${(await res.text()).slice(0, 300)}`);
  console.log(`ok  ${what}`);
  return res;
};

let up = false;
for (let i = 0; i < 90 && !up; i++) {
  up = await call('/api/v1/health').then((r) => r.ok, () => false);
  if (!up) await new Promise((r) => setTimeout(r, 1000));
}
if (!up) throw new Error(`Lumey did not answer at ${url} within 90 seconds`);

const page = await (await must('the page opens', await call('/'))).text();
const script = /src="(\/assets\/[^"]+\.js)"/.exec(page)?.[1];
if (!script) throw new Error('The page loads no script');
await must('its script loads', await call(script));

const login = await must('sign in', await call('/api/v1/auth/login', {
  method: 'POST', headers: { 'content-type': 'application/json', origin: url }, body: JSON.stringify({ email, password }),
}));
const { data } = await login.json();
const team = await must('the agents are there', await call('/api/v1/crew', { headers: { authorization: `Bearer ${data.accessToken}` } }));
const agents = (await team.json()).data?.agents;
if (!Array.isArray(agents) || agents.length < 10) throw new Error(`Expected the ten built-in agents, got ${JSON.stringify(agents).slice(0, 200)}`);

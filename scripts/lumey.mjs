#!/usr/bin/env node
/**
 * Install and start Lumey on one computer.
 *
 *   npm run setup    check the computer, prepare the database, build, create your account
 *   npm start        run Lumey at http://localhost:3000
 *   npm run doctor   say what is missing, change nothing
 *
 * Uses only Node, so it runs before anything is installed. Running setup again is safe:
 * it updates the program and the database and keeps your settings, account and data.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ENV_FILE = join(ROOT, 'backend', '.env');
const CONTAINER = 'lumey-db';
const IMAGE = 'docker.io/library/postgres:16-alpine';
const WINDOWS = process.platform === 'win32';

const say = (text) => console.log(text);
const fail = (text) => { console.error(`\n${text}\n`); process.exit(1); };
const quiet = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true });
const works = (cmd, args) => quiet(cmd, args).status === 0;

/** Run npm or npx through Node itself. On Windows they are .cmd files, which need a shell and its quoting rules. */
function npm(args, { cwd = ROOT, env = {}, tool = 'npm' } = {}) {
  const cli = [
    process.env.npm_execpath && join(process.env.npm_execpath, '..', `${tool}-cli.js`),
    join(process.execPath, '..', 'node_modules', 'npm', 'bin', `${tool}-cli.js`),
    join(process.execPath, '..', '..', 'lib', 'node_modules', 'npm', 'bin', `${tool}-cli.js`),
  ].find((p) => p && existsSync(p));
  const [cmd, rest] = cli ? [process.execPath, [cli, ...args]] : [tool, args];
  const done = spawnSync(cmd, rest, { cwd, stdio: 'inherit', env: { ...process.env, CHECKPOINT_DISABLE: '1', PRISMA_HIDE_UPDATE_MESSAGE: '1', ...env } });
  if (done.status !== 0) fail(`This step failed: ${tool} ${args.join(' ')}\nThe message above says why. After fixing it, run "npm run setup" again.`);
}

function readEnv() {
  if (!existsSync(ENV_FILE)) return {};
  return Object.fromEntries(readFileSync(ENV_FILE, 'utf8').split(/\r?\n/).flatMap((line) => {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    return m ? [[m[1], m[2].replace(/^(["'])(.*)\1$/, '$2')]] : [];
  }));
}

const containerTool = () => ['docker', 'podman'].find((t) => works(t, ['info'])) ?? null;
const bashFound = () => !WINDOWS || ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe', join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Git', 'bin', 'bash.exe')].some(existsSync) || works('bash', ['--version']);

const reachable = (host, port) => new Promise((done) => {
  const s = createConnection({ host, port, timeout: 1500 });
  s.once('connect', () => { s.destroy(); done(true); });
  for (const e of ['error', 'timeout']) s.once(e, () => { s.destroy(); done(false); });
});
const isFree = (port) => new Promise((done) => {
  const s = createServer().once('error', () => done(false)).once('listening', () => s.close(() => done(true)));
  s.listen(port, '127.0.0.1');
});

async function ollamaVersion(env) {
  const base = (env.LUMEY_LOCAL_MODEL_URL || 'http://localhost:11434/v1').replace(/\/v1\/?$/, '');
  try { return (await (await fetch(`${base}/api/version`, { signal: AbortSignal.timeout(1500) })).json()).version ?? null; } catch { return null; }
}

/** What this computer has. `need` marks the things Lumey cannot run without. */
async function look() {
  const env = readEnv();
  const db = env.DATABASE_URL ? new URL(env.DATABASE_URL) : null;
  const tool = containerTool();
  const ollama = await ollamaVersion(env);
  return { env, tool, checks: [
    { ok: Number(process.versions.node.split('.')[0]) >= 22, need: true, name: `Node.js ${process.versions.node}`, help: 'Install Node.js 22 or newer from nodejs.org.' },
    { ok: works('git', ['--version']), need: true, name: 'git', help: 'Install git from git-scm.com. Agents keep every change in git.' },
    { ok: bashFound(), need: true, name: 'bash', help: 'Install Git for Windows from git-scm.com. It includes the bash that agents run commands with.' },
    { ok: !!db || !!tool, need: true, name: db ? `database address in backend/.env (${db.hostname}:${db.port || 5432})` : `Docker or Podman${tool ? ` (${tool})` : ''}`, help: 'Start Docker or Podman, or put DATABASE_URL for your own PostgreSQL 14 or newer in backend/.env.' },
    { ok: !!ollama, need: false, name: `Ollama${ollama ? ` ${ollama}` : ''}`, help: 'Optional now. Install it from ollama.com to run models here, or connect another model server later on the Gateway page.' },
  ] };
}

function show(checks) {
  for (const c of checks) say(`  ${c.ok ? 'ok     ' : c.need ? 'MISSING' : 'later  '}  ${c.name}${c.ok ? '' : `\n           ${c.help}`}`);
  return checks.every((c) => c.ok || !c.need);
}

/** Start the database container if this computer uses ours, and wait until it answers. */
async function startDatabase(env, tool) {
  const url = new URL(env.DATABASE_URL);
  const [host, port] = [url.hostname, Number(url.port || 5432)];
  if (env.LUMEY_DB_CONTAINER && !(await reachable(host, port))) {
    if (!tool) fail('The database runs in a container, but neither Docker nor Podman is running. Start it and try again.');
    if (!works(tool, ['container', 'inspect', env.LUMEY_DB_CONTAINER])) {
      say('Starting the database. The first time, this downloads PostgreSQL (about 110 MB).');
      const made = spawnSync(tool, ['run', '-d', '--name', env.LUMEY_DB_CONTAINER, '-v', `${env.LUMEY_DB_CONTAINER}:/var/lib/postgresql/data`, '-p', `127.0.0.1:${port}:5432`,
        '-e', 'POSTGRES_USER', '-e', 'POSTGRES_PASSWORD', '-e', 'POSTGRES_DB', IMAGE], { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, POSTGRES_USER: url.username, POSTGRES_PASSWORD: decodeURIComponent(url.password), POSTGRES_DB: url.pathname.slice(1) } });
      if (made.status !== 0) fail('The database container did not start. The message above says why.');
    } else if (!works(tool, ['start', env.LUMEY_DB_CONTAINER])) fail(`The database container "${env.LUMEY_DB_CONTAINER}" did not start. "${tool} logs ${env.LUMEY_DB_CONTAINER}" says why.`);
    for (let i = 0; i < 60; i++) {
      // -h: during first start the server answers on its socket before it is ready for connections.
      if (works(tool, ['exec', env.LUMEY_DB_CONTAINER, 'pg_isready', '-h', '127.0.0.1', '-U', url.username])) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  for (let i = 0; i < 10; i++) { if (await reachable(host, port)) return; await new Promise((r) => setTimeout(r, 1000)); }
  fail(`No database answers at ${host}:${port}.`);
}

async function writeSettings(env, tool) {
  const add = {};
  if (!env.DATABASE_URL) {
    if (works(tool, ['volume', 'inspect', CONTAINER])) fail(`There is already a Lumey database on this computer (volume "${CONTAINER}"), but backend/.env with its password is missing.\nPut that file back, or, if you do not need the old data, remove the container and the volume named "${CONTAINER}" with ${tool} and run setup again.`);
    let port = 5433;
    while (!(await isFree(port))) port++;
    Object.assign(add, { DATABASE_URL: `postgresql://lumey:${randomBytes(18).toString('hex')}@127.0.0.1:${port}/lumey`, LUMEY_DB_CONTAINER: CONTAINER });
  }
  for (const k of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET']) if (!env[k]) add[k] = randomBytes(48).toString('hex');
  if (!Object.keys(add).length) return env;
  const old = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, 'utf8').replace(/\n?$/, '\n') : '# Made by "npm run setup". Keep this file private: it holds the keys to your data.\n# backend/.env.example lists every setting.\n';
  writeFileSync(ENV_FILE, old + Object.entries(add).map(([k, v]) => `${k}=${v}\n`).join(''), { mode: 0o600 });
  return { ...env, ...add };
}

async function setup(args) {
  say('\nChecking this computer');
  const found = await look();
  if (!show(found.checks)) fail('Install what is missing, then run "npm run setup" again.');

  const value = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  let [email, name] = [value('--email'), value('--name')];
  if (!email && process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    say('\nYour account stays on this computer. The email is only your sign-in name.');
    name = (await rl.question('Your name: ')).trim() || 'Admin';
    while (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email ?? '')) email = (await rl.question('Email: ')).trim();
    rl.close();
  }
  if (!email) fail('Say who the first account is for:\n  npm run setup -- --email you@example.com --name "Your Name"');

  const env = await writeSettings(found.env, found.tool);
  say('\nInstalling packages'); npm(['ci', '--no-audit', '--no-fund']);
  say('\nPreparing the database'); await startDatabase(env, found.tool);
  const backend = join(ROOT, 'backend');
  npm(['prisma', 'generate'], { cwd: backend, tool: 'npx' });
  npm(['prisma', 'migrate', 'deploy'], { cwd: backend, tool: 'npx' });
  say('\nBuilding Lumey');
  npm(['run', 'build', '-w', 'shared']);
  npm(['run', 'build', '-w', 'backend']);
  npm(['run', 'build', '-w', 'frontend'], { env: { VITE_API_URL: '' } });
  npm(['tsx', 'src/seed/index.ts'], { cwd: backend, tool: 'npx', env: { LOAD_SEED_DATA: 'false' } });
  npm(['tsx', 'scripts/bootstrap-super-admin.ts', email, name || 'Admin', '--if-none'], { cwd: backend, tool: 'npx' });
  say('Ready. Start Lumey with:\n\n  npm start\n');
}

async function start() {
  const env = readEnv();
  const server = join(ROOT, 'backend', 'dist', 'index.js');
  const web = join(ROOT, 'frontend', 'dist');
  if (!env.DATABASE_URL || !existsSync(server) || !existsSync(join(web, 'index.html'))) fail('Lumey is not set up yet. Run "npm run setup" first.');
  const port = Number(process.env.PORT ?? env.PORT ?? 3000);
  if (!(await isFree(port))) fail(`Port ${port} is in use. Is Lumey already running at http://localhost:${port}? To use another port, put PORT=3001 in backend/.env.`);
  await startDatabase(env, containerTool());
  const child = spawn(process.execPath, [server], { cwd: join(ROOT, 'backend'), stdio: 'inherit', env: { LOG_LEVEL: 'warn', ...process.env, PORT: String(port), LUMEY_WEB_DIR: web } });
  // Ctrl+C reaches the server too; stay until it has saved its work.
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { if (!WINDOWS || s === 'SIGTERM') child.kill(s); });
  child.on('exit', (code) => process.exit(code ?? 0));
  for (let i = 0; i < 120; i++) {
    if (await fetch(`http://127.0.0.1:${port}/api/v1/health`).then((r) => r.ok, () => false)) { say(`\nLumey is running at http://localhost:${port}\nPress Ctrl+C to stop it.\n`); return; }
    await new Promise((r) => setTimeout(r, 500));
  }
}

const [command = 'doctor', ...args] = process.argv.slice(2);
if (command === 'setup') await setup(args);
else if (command === 'start') await start();
else if (command === 'doctor') { say('\nChecking this computer'); process.exit(show((await look()).checks) ? 0 : 1); }
else fail('Use: setup, start or doctor.');

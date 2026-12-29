/**
 * The repository side of a mission.
 *
 * Every step works in its own worktree and ends as a commit. This file joins those
 * commits into one mission branch without checking anything out, so two steps can never
 * overwrite each other's files: git either merges them or names the files that clash.
 */
import { isTestFile } from './plan';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import prisma from '../../config/database';
import { ConflictError, ValidationError } from '../../utils/errors';
import { resolveRunRepoConfig } from '../../services/runRepoConfig.service';
import { ensureRepoClone } from '../agent-runtime/runtime/workspace/repoWorkspace';
import { hardenSandbox, resolveGitHubToken, runSandboxSetup } from '../agent-runtime/runtime/workspace/runWorkspace';
import { ownGitDirs, pinnedGitEnv, runHostGit } from '../agent-runtime/runtime/git/hostGit';
import { createGitHubProvider } from '../agent-runtime/runtime/git/githubProvider';
import { WorktreeSandbox } from '../agent-runtime/runtime/sandbox/worktreeSandbox';
import type { Sandbox } from '../agent-runtime/runtime/sandbox/sandbox';

export interface MissionWorkspace {
  readonly repoPath: string;
  /** local: Lumey's own folder for the project. existing: a repo the operator named. github: a clone. */
  readonly kind: 'local' | 'existing' | 'github';
  readonly baseBranch: string;
  readonly baseSha: string;
}

const COMMITTER = ['-c', 'user.name=Lumey', '-c', 'user.email=missions@lumey.local'];
const STARTER_IGNORE = 'node_modules/\ndist/\nbuild/\ncoverage/\n.venv/\n__pycache__/\n.env\n';

export async function git(repoPath: string, args: string[], ok: readonly number[] = [0]): Promise<{ stdout: string; exitCode: number | null }> {
  const dirs = await ownGitDirs(repoPath);
  const r = await runHostGit(args, { cwd: repoPath, env: dirs ? pinnedGitEnv(dirs, repoPath) : {} });
  if (r.exitCode === null || !ok.includes(r.exitCode)) throw new Error(`git ${args.find((a) => !a.startsWith('-') && !a.includes('=')) ?? ''} failed: ${(r.stderr || r.stdout).trim().slice(0, 400) || `exit code ${r.exitCode}`}`);
  return r;
}

export const missionBranch = (missionId: string): string => `lumey/mission-${missionId}`;

/** Where projects without a repository of their own live. */
export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env.LUMEY_DATA_DIR || path.join(os.homedir(), '.lumey'));
}

const hasCommit = async (dir: string): Promise<boolean> => !!(await ownGitDirs(dir)) && (await git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD'], [0, 1])).exitCode === 0;
const creating = new Map<string, Promise<void>>();

async function createRepo(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await runHostGit(['init', '-q', '-b', 'main', '--template=', dir]);
  await fs.writeFile(path.join(dir, '.gitignore'), STARTER_IGNORE, { flag: 'wx' }).catch(() => undefined);
  try {
    await git(dir, ['add', '.gitignore']);
    await git(dir, [...COMMITTER, 'commit', '-q', '-m', 'Start the project']);
  } catch (err) {
    // Another server may be creating the same one: then its first commit is there, or about to be.
    for (let i = 0; i < 20; i++) {
      if (await hasCommit(dir).catch(() => false)) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw err;
  }
}

/** Lumey's own git repository for a project that has none. Created on first use, kept for good. Missions that start together share one. */
export async function ensureLocalRepo(projectId: string): Promise<string> {
  const project = await prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { slug: true, name: true } });
  const dir = path.join(dataDir(), 'projects', `${project.slug.replace(/[^a-z0-9-]/gi, '-').slice(0, 40)}-${projectId.slice(0, 8)}`);
  const before = creating.get(dir);
  if (before) await before;
  else if (!(await hasCommit(dir))) {
    // Looked up again: another mission may have begun while this one was looking.
    const work = creating.get(dir) ?? createRepo(dir).finally(() => creating.delete(dir));
    creating.set(dir, work);
    await work;
  }
  return dir;
}

export async function prepareWorkspace(mission: { id: string; projectId: string; taskId: string }): Promise<MissionWorkspace> {
  const cfg = await resolveRunRepoConfig(mission.taskId);
  const token = cfg ? await resolveGitHubToken(cfg.owner, cfg.repo) : null;
  let found: Omit<MissionWorkspace, 'baseSha'>;
  let ref: string;
  if (cfg && token) {
    const repoPath = await ensureRepoClone({
      remoteUrl: `https://github.com/${cfg.owner}/${cfg.repo}.git`, cacheKey: `${cfg.owner}/${cfg.repo}`, authHeader: `Authorization: Bearer ${token}`,
    });
    found = { repoPath, kind: 'github', baseBranch: cfg.baseBranch };
    ref = `refs/remotes/origin/${cfg.baseBranch}`;
  } else if (process.env.LUMEY_RUN_REPO_PATH) {
    const repoPath = path.resolve(process.env.LUMEY_RUN_REPO_PATH);
    ref = process.env.LUMEY_RUN_REF || 'HEAD';
    found = { repoPath, kind: 'existing', baseBranch: (await git(repoPath, ['rev-parse', '--abbrev-ref', ref])).stdout.trim() };
  } else {
    found = { repoPath: await ensureLocalRepo(mission.projectId), kind: 'local', baseBranch: 'main' };
    ref = 'refs/heads/main';
  }
  const baseSha = (await git(found.repoPath, ['rev-parse', '--verify', `${ref}^{commit}`])).stdout.trim();
  await git(found.repoPath, ['update-ref', `refs/heads/${missionBranch(mission.id)}`, baseSha]);
  return { ...found, baseSha };
}

export async function branchSha(ws: MissionWorkspace, branch: string): Promise<string> {
  return (await git(ws.repoPath, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`])).stdout.trim();
}

export type MergeResult = { readonly ok: true; readonly sha: string } | { readonly ok: false; readonly conflicts: string[] };

/** Join one step's commit into the mission branch, or say which files clash. */
export async function mergeStep(ws: MissionWorkspace, branch: string, sha: string, message: string): Promise<MergeResult> {
  const ref = `refs/heads/${branch}`;
  const tip = await branchSha(ws, branch);
  const contained = await git(ws.repoPath, ['merge-base', '--is-ancestor', sha, tip], [0, 1]);
  if (contained.exitCode === 0) return { ok: true, sha: tip }; // merged before a restart
  const ahead = await git(ws.repoPath, ['merge-base', '--is-ancestor', tip, sha], [0, 1]);
  if (ahead.exitCode === 0) {
    await git(ws.repoPath, ['update-ref', ref, sha, tip]);
    return { ok: true, sha };
  }
  const merged = await git(ws.repoPath, ['merge-tree', '--write-tree', '--name-only', '--no-messages', tip, sha], [0, 1]);
  const [tree, ...files] = merged.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  if (merged.exitCode !== 0) return { ok: false, conflicts: [...new Set(files)] };
  const commit = (await git(ws.repoPath, [...COMMITTER, 'commit-tree', tree, '-p', tip, '-p', sha, '-m', message])).stdout.trim();
  await git(ws.repoPath, ['update-ref', ref, commit, tip]); // fails if someone else moved the branch
  return { ok: true, sha: commit };
}

export interface FileChange {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
}

export async function changedFiles(ws: MissionWorkspace, to: string, from: string = ws.baseSha): Promise<FileChange[]> {
  const out = await git(ws.repoPath, ['diff', '--no-renames', '--numstat', '-z', from, to]);
  return out.stdout.split('\0').filter(Boolean).map((row) => {
    const [added, removed, ...name] = row.split('\t');
    return { path: name.join('\t'), added: Number(added) || 0, removed: Number(removed) || 0 };
  });
}

export async function diffText(ws: MissionWorkspace, to: string, maxChars: number, file?: string): Promise<{ text: string; cut: boolean }> {
  const { stdout } = await git(ws.repoPath, ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', ws.baseSha, to, ...(file ? ['--', `:(literal)${file}`] : [])]);
  return stdout.length > maxChars ? { text: stdout.slice(0, maxChars), cut: true } : { text: stdout, cut: false };
}

/** What these files say on a branch, for a teammate who has to build on them. Bounded: a brief must fit a small model. */
export async function fileContents(ws: MissionWorkspace, ref: string, files: readonly string[], room = 9_000): Promise<string> {
  const parts: string[] = [];
  for (const file of new Set(files)) {
    const { exitCode, stdout } = await git(ws.repoPath, ['show', `${ref}:${file}`], [0, 128]);
    if (exitCode !== 0 || stdout.includes('\0') || stdout.length > 4_000 || stdout.length > room) continue;
    room -= stdout.length;
    parts.push(`--- ${file}\n${stdout.trimEnd()}`);
  }
  return parts.join('\n\n');
}

export async function listFiles(ws: MissionWorkspace, ref: string, max = 120): Promise<{ files: string[]; total: number }> {
  const all = (await git(ws.repoPath, ['ls-tree', '-r', '-z', '--name-only', ref])).stdout.split('\0').filter(Boolean);
  return { files: all.slice(0, max), total: all.length };
}

/** An isolated copy of the mission branch, with the same protections as any run. */
export async function openSandbox(ws: MissionWorkspace, taskId: string, opts: { ref: string; wipRef?: string; resumeBranch?: string }): Promise<Sandbox> {
  const sandbox = await hardenSandbox(await WorktreeSandbox.create({ repoPath: ws.repoPath, ...opts }));
  if (ws.kind === 'github') {
    const cfg = await resolveRunRepoConfig(taskId);
    await runSandboxSetup(sandbox, cfg?.setupCommands, cfg?.setupEnvRefs);
  }
  return sandbox;
}

export interface Checks {
  readonly command: string | null;
  readonly passed: boolean | null;
  readonly exitCode: number | null;
  readonly output: string;
  readonly sha: string;
  readonly at: string;
}

/** The project's own test command, worked out from its files. Null when it has no tests. */
export async function findTestCommand(files: readonly string[], read: (file: string) => Promise<string>): Promise<string | null> {
  if (process.env.LUMEY_TEST_CMD) return process.env.LUMEY_TEST_CMD;
  if (files.includes('package.json')) {
    const script = await read('package.json').then((t) => (JSON.parse(t) as { scripts?: { test?: unknown } }).scripts?.test).catch(() => undefined);
    if (typeof script === 'string' && script.trim() && !script.includes('no test specified')) return 'npm test';
  }
  if (files.some((f) => /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?js$/.test(f) || /(?:^|\/)test\/[^/]+\.[cm]?js$/.test(f))) return 'node --test';
  if (files.some((f) => /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/.test(f))) {
    const python = process.platform === 'win32' ? 'python' : 'python3';
    const tests = files.filter((f) => /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/.test(f));
    const usesPytest = (await Promise.all(tests.slice(0, 5).map((f) => read(f).catch(() => '')))).some((t) => /\bpytest\b/.test(t) || !/\bunittest\b/.test(t));
    return usesPytest ? `${python} -m pytest -q` : `${python} -m unittest discover -p "*test*.py"`;
  }
  if (files.includes('go.mod')) return 'go test ./...';
  if (files.includes('Cargo.toml')) return 'cargo test';
  return null;
}

const OUTPUT_TAIL = 6_000;

/** Run the project's own tests in an open workspace. Null when it has none. */
async function runTests(sandbox: Sandbox, files: string[], signal?: AbortSignal): Promise<Pick<Checks, 'command' | 'passed' | 'exitCode' | 'output'> | null> {
  const command = await findTestCommand(files, (f) => sandbox.readFile(f));
  if (!command) return null;
  const r = await sandbox.exec('bash', ['-c', command], { timeoutMs: 300_000, maxOutputBytes: 400_000, signal });
  const output = [r.stdout, r.stderr, r.timedOut ? 'Stopped after 5 minutes.' : ''].filter(Boolean).join('\n').trim();
  return { command, passed: r.exitCode === 0 && !r.timedOut, exitCode: r.exitCode, output: output.length > OUTPUT_TAIL ? `…${output.slice(-OUTPUT_TAIL)}` : output };
}


/** Mistakes whose fix is certain from the message and the file list. Saying it outright saves small models several rounds. */
export function certainFixes(output: string, files: readonly string[]): string[] {
  const fixes = new Set<string>();
  const missing = /Cannot find module '([^'\n]+)' imported from ([^\n]+)/g;
  for (const [, wanted, from] of output.matchAll(missing)) {
    const [w, f] = [wanted, from.trim()].map((p) => p.replace(/\\/g, '/'));
    const target = files.find((x) => w.endsWith(`/${x.replace(/\.[cm]?js$/, '')}`) && /\.[cm]?js$/.test(x));
    const importer = files.find((x) => f.endsWith(`/${x}`));
    if (!target || !importer) continue;
    const rel = path.posix.relative(path.posix.dirname(importer), target);
    fixes.add(`${importer} must import '${rel.startsWith('.') ? rel : `./${rel}`}', with the file ending. ES modules do not add it.`);
  }
  // "node test" runs a file called test. The test runner is "node --test".
  if (/^> node test\b/m.test(output) && /Cannot find module '[^'\n]*[\\/]test'/.test(output) && !files.some((f) => /^test(\.[cm]?js$|\.json$|\/)/.test(f))) {
    fixes.add('In package.json the test script must be exactly "node --test", with the two dashes. "node test" looks for a file named test.');
  }
  return [...fixes];
}

/** The lines that say what went wrong, once each. Long stack traces hide the cause from small models. */
export function failureReasons(output: string): string[] {
  const said = output.split('\n').map((l) => l.trim()).filter((l) => l.length < 300 && /(^|\b)\w*(Error|Exception)\b|^(expected|actual|assert|error|FAILED)\b|^[+-] (expected|actual)|did you mean/i.test(l) && !/^at |\($/.test(l));
  return [...new Set(said)].slice(0, 8);
}

const PARSE = `
import vm from 'node:vm'; import { readFileSync } from 'node:fs'; const bad = [];
for (const f of JSON.parse(process.argv[1])) {
  try {
    const text = readFileSync(f, 'utf8');
    const own = './' + f.split('/').pop();
    if ([...text.matchAll(/^\\s*(?:import|export)\\s[^;]*?from\\s*['"]([^'"]+)['"]/gm)].some((m) => m[1] === own)) { bad.push(f + ' cannot be read: it imports from itself, so the code it should hold is missing. Write that code here, in full.'); continue; }
    if (f.endsWith('.json')) JSON.parse(text);
    else if (f.endsWith('.mjs') || (!f.endsWith('.cjs') && /^\\s*(import\\s*[\\w{*'"]|export\\s)/m.test(text))) new vm.SourceTextModule(text, { identifier: f });
    else vm.compileFunction(text, ['exports', 'require', 'module', '__filename', '__dirname'], { filename: f });
  } catch (e) { bad.push(f + ' cannot be read: ' + String(e.stack ?? e).split('\\n').filter((l) => l.trim() && !/^\\s+at /.test(l)).slice(0, 5).join('\\n')); }
}
process.stdout.write(JSON.stringify(bad));
`;

/** JavaScript and JSON files that do not even parse. They are not run. */
export async function unreadableFiles(sandbox: Sandbox, files: readonly string[], signal?: AbortSignal): Promise<string[]> {
  const known = files.filter((f) => /\.(?:[cm]?js|json)$/.test(f)).slice(0, 50);
  if (!known.length) return [];
  const r = await sandbox.exec('node', ['--experimental-vm-modules', '--no-warnings', '--input-type=module', '-e', PARSE, JSON.stringify(known)], { timeoutMs: 20_000, signal });
  try {
    return JSON.parse(r.stdout) as string[];
  } catch {
    return []; // could not check, so there is nothing to claim
  }
}

/** The same text without import lines that repeat an earlier one word for word. */
export function withoutRepeatedImports(text: string): string {
  const seen = new Set<string>();
  return text.split('\n').filter((l) => {
    const line = l.trimEnd();
    if (!/^import\s.*['"];?$/.test(line)) return true;
    if (seen.has(line)) return false;
    seen.add(line);
    return true;
  }).join('\n');
}

/**
 * Small models import the same thing twice and then cannot find it. The file cannot run like
 * that, so dropping the repeat loses nothing. Kept only when the file can be read afterwards.
 */
async function dropRepeatedImports(sandbox: Sandbox, broken: string[], signal?: AbortSignal): Promise<{ broken: string[]; fixed: string[] }> {
  const left: string[] = [];
  const fixed: string[] = [];
  for (const problem of broken) {
    const file = problem.slice(0, problem.indexOf(' cannot be read: '));
    if (!problem.includes('has already been declared')) { left.push(problem); continue; }
    const before = await sandbox.readFile(file);
    const after = withoutRepeatedImports(before);
    if (after === before) { left.push(problem); continue; }
    await sandbox.writeFile(file, after);
    const still = await unreadableFiles(sandbox, [file], signal);
    if (!still.length) { fixed.push(file); continue; }
    await sandbox.writeFile(file, before);
    left.push(problem);
  }
  return { broken: left, fixed };
}

/** Planned files that are not there. Someone who changed nothing and left these missing has not done their part. */
export const missingFiles = (planned: readonly string[], present: readonly string[]): string[] => {
  const there = new Set(present);
  // Plans also name folders and patterns, which cannot be checked by name.
  return planned.filter((f) => /\.\w+$/.test(f) && !f.includes('*') && !there.has(f));
};

/**
 * Whether work that was asked to make the tests pass really does. The agent's word is not
 * enough: the tests run in its own workspace, and what they say goes back to it.
 */
export async function testsAgree(sandbox: Sandbox, signal?: AbortSignal, onlyOwnTests = false, planned: readonly string[] = []): Promise<{ passed: boolean; inconclusive?: boolean; feedback: string; needsFile?: boolean }> {
  const changed = await sandbox.exec('git', ['status', '--porcelain', '-uall']);
  const { broken, fixed } = await dropRepeatedImports(sandbox, await unreadableFiles(sandbox, changed.stdout.split('\n').filter((l) => l && !/^.?D/.test(l)).map((l) => l.slice(3).trim()), signal), signal);
  const tidied = fixed.length ? ` Lumey removed a repeated import from ${fixed.join(', ')}.` : '';
  if (broken.length) return { passed: false, needsFile: broken.some((b) => b.includes('it imports from itself')), feedback: `This cannot run yet:\n${broken.join('\n\n')}\n\nFix that first.` };
  if (onlyOwnTests) {
    // Someone building one part answers for the tests they wrote, not for parts that are still to come.
    if (planned.length && !changed.stdout.trim()) {
      const present = await sandbox.exec('git', ['ls-files', '-co', '--exclude-standard']);
      const missing = missingFiles(planned, present.stdout.split('\n'));
      if (missing.length) return { passed: false, feedback: `Nothing has been written yet, and ${missing.join(', ')} does not exist. Creating it is your part.`, needsFile: true };
    }
    if (!changed.stdout.split('\n').some((l) => isTestFile(l.slice(3)))) return { passed: true, feedback: `No tests were changed in this step.${tidied}` };
  }
  const listed = await sandbox.exec('git', ['ls-files', '-co', '--exclude-standard']);
  const files = listed.stdout.split('\n').filter(Boolean);
  const t = await runTests(sandbox, files, signal);
  if (!t) return { passed: true, feedback: `The project has no tests.${tidied}` };
  if (t.passed) return { passed: true, feedback: `${t.command} passed.${tidied}` };
  const reasons = failureReasons(t.output);
  const fixes = certainFixes(t.output, files);
  return {
    passed: false,
    feedback: [`I ran \`${t.command}\` and it still fails.${tidied}`, ...(fixes.length ? ['Do this:', ...fixes.map((r) => `- ${r}`)] : []), ...(reasons.length ? ['What it says:', ...reasons.map((r) => `- ${r}`)] : []), '', 'End of the output:', t.output.slice(-1_500), '', 'Read the file it names, change it with your tools, and do not stop before the cause is gone.'].join('\n'),
  };
}

/** For work that was asked to change something: the tests, and once per run the question where the change is. */
export function changeAgrees(sandbox: Sandbox, signal?: AbortSignal) {
  let asked = false;
  return async (): ReturnType<typeof testsAgree> => {
    const tests = await testsAgree(sandbox, signal);
    if (!tests.passed || asked || (await sandbox.exec('git', ['status', '--porcelain', '-uall'])).stdout.trim()) return tests;
    asked = true;
    return { passed: false, feedback: 'You stopped, but no file has changed. Reading a file or describing a change does not make it. Make the change now with edit_file or write_file. Only if nothing has to change, stop again and say why.' };
  };
}

/** Run the tests in a clean copy of the mission branch. The platform does this, not an agent. */
export async function runChecks(ws: MissionWorkspace, taskId: string, branch: string, signal?: AbortSignal): Promise<Checks> {
  const sha = await branchSha(ws, branch);
  const { files } = await listFiles(ws, sha, 20_000);
  const sandbox = await openSandbox(ws, taskId, { ref: sha });
  try {
    const result = await runTests(sandbox, files, signal) ?? { command: null, passed: null, exitCode: null, output: 'The project has no tests to run.' };
    return { ...result, sha, at: new Date().toISOString() };
  } finally {
    await sandbox.dispose();
  }
}

export interface Delivery {
  readonly message: string;
  readonly url: string | null;
}

/** Hand over accepted work: into the project folder, as a branch, or as a pull request. */
export async function deliver(ws: MissionWorkspace, mission: { id: string; taskId: string; branch: string; title: string; body: string }): Promise<Delivery> {
  if (ws.kind === 'existing') return { message: `The work is on branch ${mission.branch} in ${ws.repoPath}. Your own checkout was not touched.`, url: null };
  if (ws.kind === 'local') {
    const status = await git(ws.repoPath, ['status', '--porcelain', '--untracked-files=no']);
    if (status.stdout.trim()) throw new ConflictError(`There are unsaved changes in ${ws.repoPath}. Commit or undo them, then accept again.`);
    try {
      await git(ws.repoPath, [...COMMITTER, 'merge', '--no-ff', '-q', '-m', mission.title, mission.branch]);
    } catch (err) {
      await git(ws.repoPath, ['merge', '--abort'], [0, 128]).catch(() => undefined);
      throw new ConflictError(`The work no longer fits onto ${ws.baseBranch}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { message: `Merged into ${ws.baseBranch} in ${ws.repoPath}.`, url: null };
  }
  const cfg = await resolveRunRepoConfig(mission.taskId);
  const token = cfg ? await resolveGitHubToken(cfg.owner, cfg.repo) : null;
  if (!cfg || !token) throw new ValidationError('The GitHub connection for this project is gone. Reconnect it, then accept again.');
  const sandbox = await WorktreeSandbox.create({ repoPath: ws.repoPath, ref: mission.branch });
  try {
    const provider = createGitHubProvider({ push: (input) => sandbox.pushBranch(input), token, owner: cfg.owner, repo: cfg.repo });
    const pr = await provider.openPullRequest({ branch: mission.branch, base: cfg.baseBranch, title: mission.title, body: mission.body });
    return { message: `Opened a pull request for ${cfg.owner}/${cfg.repo}.`, url: pr.url };
  } finally {
    await sandbox.dispose();
  }
}

/** Remove the branch of a mission nobody wants. The commits stay in git until it cleans up. */
export async function dropBranch(ws: MissionWorkspace, branch: string): Promise<void> {
  await git(ws.repoPath, ['update-ref', '-d', `refs/heads/${branch}`]).catch(() => undefined);
}

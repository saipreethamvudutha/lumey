/**
 * A person takes a mission over, changes the files themselves, and hands it back.
 *
 * Taking over stops the agents, keeps what they had written so far, and opens the mission's
 * branch as an ordinary folder. Handing back commits what the person changed under their own
 * name, and the team goes on from there: open steps continue, and the tests and the reviewers
 * look at the new state like at any other change.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { MissionStatus, MissionStepKind, MissionStepStatus, Prisma, RunStatus, type Mission, type MissionStep } from '@prisma/client';
import prisma from '../../config/database';
import { logger } from '../../lib/logger';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors';
import { transitionRun } from '../../services/agentRun.service';
import { onMission, recordCorrections } from '../../services/agentCorrection.service';
import { ownGitDirs, pinnedGitEnv, runHostGit, type GitDirs } from '../agent-runtime/runtime/git/hostGit';
import { WorktreeSandbox } from '../agent-runtime/runtime/sandbox/worktreeSandbox';
import { cancelRun } from '../agent-runtime/runOrchestrator';
import { wipRefForRun } from '../agent-runtime/runRefs';
import { missionEngine, note, RUN_LIVE } from './missionEngine';
import type { StepResult } from './missionRun';
import { branchSha, changedFiles, dataDir, git, mergeStep, type MissionWorkspace } from './missionWorkspace';
import { authorOf, change, mustBe, owned, type Viewer } from './missionAccess';
import { fixer, type CrewMember } from './plan';

export interface Takeover {
  readonly byId: string;
  readonly byName: string;
  readonly at: string;
  /** The status it had before. */
  readonly from: MissionStatus;
  /** The folder with the mission's branch. Null while it is being opened. */
  readonly dir: string | null;
  /** Where the branch stood when the person began. */
  readonly sha: string | null;
  readonly gitDirs: GitDirs | null;
}

const STOP_WAIT_MS = 20_000;
/** Larger files belong in an editor, not in a text box. */
const MAX_EDIT_BYTES = 500_000;
const OPEN_STEP: MissionStepStatus[] = [MissionStepStatus.PENDING, MissionStepStatus.RUNNING, MissionStepStatus.FAILED];
const BUILDS: MissionStepKind[] = [MissionStepKind.WORK, MissionStepKind.FIX];

const crewOf = (m: Mission) => m.crew as unknown as CrewMember[];
const wsOf = (m: Mission) => m.workspace as unknown as MissionWorkspace;
const nameOf = (m: Mission, id: string) => crewOf(m).find((c) => c.agentId === id)?.name ?? 'An agent';
export const takeoverOf = (m: Pick<Mission, 'takeover'>) => m.takeover as unknown as Takeover | null;

const inFolder = (t: Takeover, args: string[]) => runHostGit(args, { cwd: t.dir!, env: pinnedGitEnv(t.gitDirs!, t.dir!) });

/** Its output, or an error: a git that failed must never look like "no files". */
async function out(t: Takeover, args: string[]): Promise<string> {
  const r = await inFolder(t, args);
  if (r.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.stdout).trim().slice(0, 400)}`);
  return r.stdout;
}

const must = async (t: Takeover, args: string[]) => (await out(t, args)).trim();

/** The person who took it, or someone who can step in when they are away. */
function assertMayHandBack(viewer: Viewer, t: Takeover): void {
  if (viewer.id !== t.byId && viewer.role !== 'SUPER_ADMIN' && viewer.role !== 'ADMIN') throw new ForbiddenError(`${t.byName} is working on this. Only they or an admin can hand it back.`);
}

/** Wait until no server works on this mission any more. False = something is still busy. */
async function quiet(missionId: string): Promise<boolean> {
  for (const end = Date.now() + STOP_WAIT_MS; ; ) {
    const now = new Date();
    const [engine, runs] = await Promise.all([
      prisma.mission.count({ where: { id: missionId, leaseUntil: { gt: now } } }),
      prisma.agentRun.findMany({ where: { missionStep: { missionId }, OR: [{ status: { in: [...RUN_LIVE] } }, { claimedBy: { not: null }, leaseExpiresAt: { gt: now } }] }, select: { id: true, status: true } }),
    ]);
    if (!engine && !runs.length) return true;
    if (Date.now() > end) return false;
    // Again on every look: the engine may have started one just before it saw the new status.
    if (!engine) await Promise.allSettled(runs.filter((r) => RUN_LIVE.has(r.status)).map((r) => cancelRun(r.id)));
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** Put what the stopped agents had written onto the branch, as far as it fits. */
async function gather(m: Mission): Promise<string[]> {
  const said: string[] = [];
  const steps = await prisma.missionStep.findMany({ where: { missionId: m.id, status: MissionStepStatus.RUNNING }, orderBy: { position: 'asc' }, include: { runs: { orderBy: { createdAt: 'desc' }, take: 1 } } });
  for (const s of steps) {
    const run = s.runs[0];
    const r = (s.result ?? {}) as StepResult;
    const saved = run && r.runId === run.id ? r : null;
    let done = false;
    if (run && BUILDS.includes(s.kind)) {
      const wip = await git(wsOf(m).repoPath, ['rev-parse', '--verify', '--quiet', `${wipRefForRun(run.id)}^{commit}`], [0, 1]);
      const sha = saved?.sha ?? (wip.stdout.trim() || null);
      const merged = sha ? await mergeStep(wsOf(m), m.branch!, sha, `${s.title} (${nameOf(m, s.agentId)}${saved ? '' : ', unfinished'})`) : null;
      if (merged && !merged.ok) said.push(`What ${nameOf(m, s.agentId)} had written for "${s.title}" does not fit with ${merged.conflicts.join(', ') || 'the other changes'} and was left out.`);
      else if (merged && !saved) said.push(`${nameOf(m, s.agentId)} was in the middle of "${s.title}". What it had so far is included.`);
      done = Boolean(saved && !saved.unfinished && run.status === RunStatus.AWAITING_REVIEW && (!merged || merged.ok));
      if (done) await transitionRun(run.id, RunStatus.SUCCEEDED);
    }
    await prisma.missionStep.update({ where: { id: s.id }, data: done ? { status: MissionStepStatus.DONE, endedAt: new Date() } : { status: MissionStepStatus.PENDING, error: null } });
  }
  return said;
}

async function openFolder(m: Mission): Promise<{ dir: string; gitDirs: GitDirs }> {
  const base = path.join(dataDir(), 'takeovers');
  await fs.mkdir(base, { recursive: true });
  // A new name every time: a folder that is still open in an editor cannot be removed on Windows.
  const dir = path.join(base, `${m.id.slice(0, 8)}-${Date.now().toString(36)}`);
  await git(wsOf(m).repoPath, ['worktree', 'prune']);
  await git(wsOf(m).repoPath, ['worktree', 'add', dir, m.branch!]);
  const where = await runHostGit(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], { cwd: dir });
  const [gitDir, commonDir] = where.stdout.trim().split(/\r?\n/);
  if (where.exitCode !== 0 || !gitDir || !commonDir) throw new Error(`cannot find the git directory of ${dir}`);
  return { dir, gitDirs: { gitDir, commonDir } };
}

/** Take the folder away. The branch and its commits stay. */
async function closeFolder(m: Mission, t: Takeover): Promise<void> {
  if (!t.dir || !t.gitDirs) return;
  // First let go of the branch, so a folder that cannot be removed never blocks the next one.
  await inFolder(t, ['checkout', '-q', '--detach']).catch(() => undefined);
  const dirs = await ownGitDirs(wsOf(m).repoPath);
  const r = await runHostGit(['worktree', 'remove', '--force', t.dir], { cwd: wsOf(m).repoPath, env: dirs ? pinnedGitEnv(dirs) : {} }).catch(() => null);
  if (r?.exitCode === 0) return;
  await fs.rm(t.dir, { recursive: true, force: true }).catch((err) => logger.warn({ err, dir: t.dir }, '[missions] could not remove the folder of a takeover'));
  await git(wsOf(m).repoPath, ['worktree', 'prune']).catch(() => undefined);
}

export async function takeOver(viewer: Viewer, id: string) {
  const m = await owned(viewer, id);
  mustBe(m, [MissionStatus.RUNNING, MissionStatus.PAUSED, MissionStatus.BLOCKED, MissionStatus.AWAITING_REVIEW, MissionStatus.PLAN_READY], 'take over');
  if (!m.workspace || !m.branch) throw new ConflictError('There is nothing to take over yet: the team has no workspace.');
  const me = await authorOf(viewer.id);
  const t: Takeover = { byId: viewer.id, byName: me.name, at: new Date().toISOString(), from: m.status, dir: null, sha: null, gitDirs: null };
  await change(m, MissionStatus.TAKEN_OVER, { takeover: t as unknown as Prisma.InputJsonValue });
  missionEngine.interrupt(id);
  try {
    const stopped = await quiet(id);
    const said = await gather(m);
    if (!stopped) said.push('One agent did not stop in time. Its last changes may be missing.');
    const folder = await openFolder(m);
    const sha = await branchSha(wsOf(m), m.branch);
    await prisma.mission.update({ where: { id }, data: { takeover: { ...t, ...folder, sha } as unknown as Prisma.InputJsonValue } });
    await note(id, 'taken_over', [`${me.name} took over.`, ...said].join(' '), null, { by: viewer.id });
    return { dir: folder.dir, notes: said };
  } catch (err) {
    logger.error({ err, missionId: id }, '[missions] could not open a mission for a person');
    const reason = `Could not open the work for ${me.name}: ${err instanceof Error ? err.message : String(err)}`;
    await prisma.missionStep.updateMany({ where: { missionId: id, status: MissionStepStatus.RUNNING }, data: { status: MissionStepStatus.PENDING } });
    await prisma.mission.updateMany({ where: { id, status: MissionStatus.TAKEN_OVER }, data: { status: MissionStatus.BLOCKED, blockedReason: reason, takeover: Prisma.DbNull } });
    await note(id, 'blocked', reason);
    throw err;
  }
}

/** Commit what the person changed, under their name. Returns where the branch stands now. */
async function saveWork(m: Mission, t: Takeover): Promise<string> {
  const there = t.dir && (await fs.stat(t.dir).catch(() => null))?.isDirectory();
  if (!there) return branchSha(wsOf(m), m.branch!); // they removed it: only what they committed counts
  const head = await inFolder(t, ['symbolic-ref', '--quiet', 'HEAD']);
  if (head.exitCode !== 0 && head.exitCode !== 1) throw new Error(`git symbolic-ref failed: ${head.stderr.trim().slice(0, 400)}`); // 1: on no branch
  const on = head.stdout.trim();
  if (on !== `refs/heads/${m.branch}`) throw new ConflictError(`The folder is not on the mission's branch any more. Finish any rebase, run "git switch ${m.branch}" in ${t.dir}, then hand back again.`);
  if (await must(t, ['ls-files', '-u'])) throw new ConflictError('Some files still have merge conflicts. Resolve them, then hand back again.');
  await must(t, ['add', '-A']);
  if ((await inFolder(t, ['diff', '--cached', '--quiet'])).exitCode !== 0) {
    const who = await authorOf(t.byId);
    await must(t, ['-c', `user.name=${who.name}`, '-c', `user.email=${who.email}`, 'commit', '-q', '--no-verify', '-m', `Changes by ${who.name}`]);
  }
  const sha = await must(t, ['rev-parse', 'HEAD']);
  const base = await inFolder(t, ['merge-base', '--is-ancestor', wsOf(m).baseSha, sha]);
  if (base.exitCode !== 0) throw new ConflictError('The branch no longer contains the version the mission started from. Put that history back, then hand back again.');
  return sha;
}

/** Steps for the reviewers who already gave their opinion, so they look at the new state too. */
function reviewAgain(m: Mission, steps: MissionStep[]): Prisma.MissionStepCreateManyInput[] {
  const reviews = steps.filter((s) => s.kind === MissionStepKind.REVIEW);
  const waiting = new Set(reviews.filter((s) => s.status === MissionStepStatus.PENDING).map((s) => s.agentId));
  const again = [...new Set(reviews.filter((s) => s.status === MissionStepStatus.DONE).map((s) => s.agentId))].filter((a) => !waiting.has(a));
  return again.map((agentId, i) => ({ missionId: m.id, position: 100 + reviews.length + i, key: `review-${reviews.length + i + 1}`, kind: MissionStepKind.REVIEW, title: 'Review the work again', brief: 'Review the finished work against the goal.', agentId }));
}

export interface HandBack {
  /** What the team should do next, in the person's words. */
  note?: string;
  /** Keys of open steps the person finished themselves. */
  finished?: string[];
}

export async function handBack(viewer: Viewer, id: string, input: HandBack = {}) {
  const m = await owned(viewer, id);
  mustBe(m, [MissionStatus.TAKEN_OVER], 'hand back');
  const t = takeoverOf(m)!;
  assertMayHandBack(viewer, t);
  if (!t.dir) throw new ConflictError('The work is still being opened. Try again in a moment.');
  const text = input.note?.trim() ?? '';
  const steps = await prisma.missionStep.findMany({ where: { missionId: id }, orderBy: { position: 'asc' } });
  const open = steps.filter((s) => BUILDS.includes(s.kind) && OPEN_STEP.includes(s.status));
  const finished = new Set(input.finished ?? []);
  const unknown = [...finished].filter((k) => !open.some((s) => s.key === k));
  if (unknown.length) throw new ValidationError(`These steps are not open: ${unknown.join(', ')}.`);
  const left = open.filter((s) => !finished.has(s.key));
  const who = fixer(crewOf(m));
  const extra = Boolean(text && !left.length);
  if (extra && !who) throw new ValidationError('Nobody on this team is allowed to change files.');

  const sha = await saveWork(m, t);
  const files = (await changedFiles(wsOf(m), sha, t.sha!)).map((f) => f.path);
  const fixes = steps.filter((s) => s.kind === MissionStepKind.FIX).length;
  const away = Date.now() - new Date(t.at).getTime();
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.mission.updateMany({
      where: { id, status: MissionStatus.TAKEN_OVER },
      // The time a person worked is not the team's: it does not count towards its limit.
      data: { status: MissionStatus.RUNNING, takeover: Prisma.DbNull, blockedReason: null, summary: null, fixRounds: 0, ...(m.startedAt ? { startedAt: new Date(m.startedAt.getTime() + away) } : {}) },
    });
    if (!count) throw new ConflictError('It was already handed back.');
    for (const s of open.filter((x) => finished.has(x.key))) {
      await tx.missionStep.update({ where: { id: s.id }, data: { status: MissionStepStatus.DONE, endedAt: now, error: null, result: { by: t.byName, report: 'Done by hand.', changedFiles: files } satisfies StepResult as Prisma.InputJsonValue } });
    }
    await tx.missionStep.updateMany({ where: { missionId: id, status: { in: [MissionStepStatus.RUNNING, MissionStepStatus.FAILED] } }, data: { status: MissionStepStatus.PENDING, attempts: 0, error: null, endedAt: null } });
    if (extra) await tx.missionStep.create({ data: { missionId: id, position: 11 + fixes, key: `fix-${fixes + 1}`, kind: MissionStepKind.FIX, title: `Carry on from ${t.byName}'s changes`, brief: `${t.byName}, who owns this work, asks for:\n${text}`, agentId: who!.agentId } });
    if (files.length) await tx.missionStep.createMany({ data: reviewAgain(m, steps) });
    await tx.missionEvent.create({
      data: { missionId: id, type: 'handed_back', message: `${t.byName} handed it back: ${files.length ? `${files.length} file${files.length === 1 ? '' : 's'} changed` : 'no files changed'}.${text ? ` "${text.slice(0, 500)}"` : ''}`, data: { by: t.byId, byName: t.byName, files, note: text, sha } },
    });
  });
  await closeFolder(m, t);
  if (text) {
    const touched = steps.filter((s) => BUILDS.includes(s.kind) && ((s.result ?? {}) as StepResult).changedFiles?.some((f) => files.includes(f))).map((s) => s.agentId);
    await recordCorrections(onMission(m), viewer.id, 'handed_back', (touched.length ? [...new Set(touched)] : who ? [who.agentId] : []).map((agentId) => ({ agentId, text })));
  }
  void missionEngine.kick(id);
  return { files, sha };
}

/** Before a mission is stopped for good: keep what the person did on its branch. */
export async function endTakeover(viewer: Viewer, m: Mission): Promise<(() => Promise<void>) | null> {
  const t = takeoverOf(m);
  if (m.status !== MissionStatus.TAKEN_OVER || !t) return null;
  assertMayHandBack(viewer, t);
  if (!t.dir) return null;
  await saveWork(m, t);
  return () => closeFolder(m, t);
}

// ─── The same folder, in the browser ───

/** Paths that would reach git's own files, in any spelling Windows accepts for them. */
const GIT_PART = /^\.git[. ]*$|^git~\d+$/i;

function safePath(file: string): string {
  const parts = file.split(/[\\/]/);
  if (!file || file.length > 1_000 || path.isAbsolute(file) || /[\0:]/.test(file) || parts.some((p) => !p || p === '.' || p === '..' || GIT_PART.test(p))) throw new ValidationError('That is not a file of this project.');
  return parts.join('/');
}

async function opened(viewer: Viewer, id: string, toWrite: boolean): Promise<Takeover & { dir: string }> {
  const m = await owned(viewer, id);
  mustBe(m, [MissionStatus.TAKEN_OVER], 'open the files of');
  const t = takeoverOf(m)!;
  if (!t.dir) throw new ConflictError('The work is still being opened. Try again in a moment.');
  if (toWrite && viewer.id !== t.byId) throw new ForbiddenError(`${t.byName} is working on this. Only they can change files.`);
  return t as Takeover & { dir: string };
}

const versionOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex').slice(0, 16);

/** The file's bytes, or null when it does not exist. Links are never followed. */
async function bytesOf(t: { dir: string }, file: string): Promise<Buffer | null> {
  const box = new WorktreeSandbox(t.dir);
  const stat = await fs.lstat(box.resolve(file)).catch(() => null);
  if (!stat) return null;
  if (!stat.isFile()) throw new ValidationError('That is not a file that can be edited here.');
  if (stat.size > MAX_EDIT_BYTES) throw new ValidationError(`This file is too large to edit here. Open it in ${t.dir}.`);
  await box.readFile(file); // refuses a folder on the way that is a link to somewhere else
  return fs.readFile(box.resolve(file));
}

function asText(bytes: Buffer): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return text.includes('\0') ? null : text;
  } catch {
    return null;
  }
}

export async function listTakeoverFiles(viewer: Viewer, id: string) {
  const t = await opened(viewer, id, false);
  const names = async (args: string[]) => (await out(t, args)).split('\0').filter(Boolean);
  const [all, gone, since, fresh] = await Promise.all([
    names(['ls-files', '-z', '-co', '--exclude-standard']), names(['ls-files', '-z', '-d']),
    names(['diff', '--no-renames', '--name-only', '-z', t.sha!]), names(['ls-files', '-z', '-o', '--exclude-standard']),
  ]);
  const missing = new Set(gone);
  const changed = new Set([...since, ...fresh]);
  const files = [...new Set(all)].filter((f) => !missing.has(f)).sort();
  return { files: files.slice(0, 5_000).map((f) => ({ path: f, changed: changed.has(f) })), deleted: gone, cut: files.length > 5_000 };
}

export async function readTakeoverFile(viewer: Viewer, id: string, file: string) {
  const t = await opened(viewer, id, false);
  const bytes = await bytesOf(t, safePath(file));
  if (!bytes) throw new NotFoundError('File');
  const text = asText(bytes);
  if (text === null) throw new ValidationError('This is not a text file.');
  return { path: safePath(file), content: text.replace(/\r\n/g, '\n'), version: versionOf(bytes) };
}

/** Save one file. `version` is the one that was read; null creates a new file. */
export async function writeTakeoverFile(viewer: Viewer, id: string, input: { path: string; content: string | null; version: string | null }) {
  const t = await opened(viewer, id, true);
  const file = safePath(input.path);
  const now = await bytesOf(t, file);
  if ((now ? versionOf(now) : null) !== input.version) throw new ConflictError(input.version ? 'This file was changed somewhere else since you opened it. Open it again.' : 'A file with this name exists already.');
  if (input.content === null) {
    if (now) await fs.unlink(new WorktreeSandbox(t.dir).resolve(file));
    return { path: file, version: null };
  }
  // A text box turns every line ending into \n. Give the file back the one it had.
  const windows = now ? asText(now)?.includes('\r\n') : false;
  const text = input.content.replace(/\r\n/g, '\n');
  const content = windows ? text.replace(/\n/g, '\r\n') : text;
  await new WorktreeSandbox(t.dir).writeFile(file, content);
  return { path: file, version: versionOf(Buffer.from(content, 'utf8')) };
}

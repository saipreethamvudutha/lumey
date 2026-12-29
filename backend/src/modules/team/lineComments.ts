/** What people say about single lines of a mission's changes, and how it reaches the team. */
import { MissionStatus, type Mission, type MissionLineComment } from '@prisma/client';
import prisma from '../../config/database';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors';
import { branchSha, changedFiles, git, type MissionWorkspace } from './missionWorkspace';
import { mustBe, owned, type Viewer } from './missionAccess';

const ACTIVE = Object.values(MissionStatus).filter((s) => s !== MissionStatus.COMPLETED && s !== MissionStatus.CANCELLED);
/** More than this at once is a new task, and would not fit a small model. */
export const MAX_OPEN = 50;

const wsOf = (m: Mission) => m.workspace as unknown as MissionWorkspace;
const clean = (line: string) => line.replace(/\r$/, '').slice(0, 500);

async function linesAt(m: Mission, ref: string, file: string): Promise<string[] | null> {
  const r = await git(wsOf(m).repoPath, ['show', `${ref}:${file}`], [0, 128]);
  if (r.exitCode !== 0) return null;
  const lines = r.stdout.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export async function addLineComment(viewer: Viewer, id: string, input: { path: string; line: number; oldSide?: boolean; body: string }) {
  const m = await owned(viewer, id);
  mustBe(m, ACTIVE, 'comment on');
  if (!m.workspace || !m.branch) throw new ConflictError('Nothing has been changed yet.');
  const sha = await branchSha(wsOf(m), m.branch);
  if (!(await changedFiles(wsOf(m), sha)).some((f) => f.path === input.path)) throw new ValidationError('This mission did not change that file.');
  const lines = await linesAt(m, input.oldSide ? wsOf(m).baseSha : sha, input.path);
  const quote = lines?.[input.line - 1];
  if (quote === undefined) throw new ValidationError('That line does not exist any more. Load the page again.');
  if ((await prisma.missionLineComment.count({ where: { missionId: id, stepKey: null, resolvedAt: null } })) >= MAX_OPEN) throw new ValidationError(`There are ${MAX_OPEN} comments already. Send them first.`);
  return prisma.missionLineComment.create({ data: { missionId: id, authorId: viewer.id, path: input.path, line: input.line, oldSide: input.oldSide ?? false, quote: clean(quote), body: input.body.trim() } });
}

async function find(viewer: Viewer, id: string, commentId: string): Promise<MissionLineComment> {
  await owned(viewer, id);
  const c = await prisma.missionLineComment.findFirst({ where: { id: commentId, missionId: id } });
  if (!c) throw new NotFoundError('Comment');
  return c;
}

export async function removeLineComment(viewer: Viewer, id: string, commentId: string): Promise<void> {
  const c = await find(viewer, id, commentId);
  if (c.authorId !== viewer.id && viewer.role !== 'SUPER_ADMIN') throw new ForbiddenError('Only the person who wrote a comment can remove it.');
  const { count } = await prisma.missionLineComment.deleteMany({ where: { id: commentId, stepKey: null } });
  if (!count) throw new ConflictError('The team already has this comment. Mark it as settled instead.');
}

export async function settleLineComment(viewer: Viewer, id: string, commentId: string, settled: boolean): Promise<void> {
  await find(viewer, id, commentId);
  await prisma.missionLineComment.update({ where: { id: commentId }, data: { resolvedAt: settled ? new Date() : null } });
}

/**
 * The comments of a mission with what became of the line each is about. That is read from the
 * files, not from what an agent says: "changed" means the line is different now, not that it is right.
 */
export async function lineCommentsOf(m: Mission) {
  const rows = await prisma.missionLineComment.findMany({ where: { missionId: m.id }, orderBy: { createdAt: 'asc' }, include: { author: { select: { name: true } } } });
  if (!rows.length || !m.workspace || !m.branch) return [];
  const sha = await branchSha(wsOf(m), m.branch).catch(() => null);
  const now = new Map<string, string[] | null>();
  for (const file of sha ? new Set(rows.map((r) => r.path)) : []) now.set(file, await linesAt(m, sha!, file).catch(() => null));
  return rows.map(({ author, authorId, ...r }) => {
    const lines = now.get(r.path)?.map(clean);
    // A removed line has no place in the new file, so there is nothing to compare.
    const at = r.oldSide || !lines ? -1 : lines[r.line - 1] === r.quote ? r.line : lines.indexOf(r.quote) + 1 || -1;
    return { ...r, authorId, author: author.name, now: r.oldSide ? 'removed' as const : at > 0 ? 'same' as const : 'changed' as const, nowLine: at > 0 ? at : null };
  });
}

export const unsentComments = (missionId: string) => prisma.missionLineComment.findMany({ where: { missionId, stepKey: null, resolvedAt: null }, orderBy: [{ path: 'asc' }, { line: 'asc' }] });

/** The comments as an agent reads them: the place, the line itself, and what to do about it. */
export const asBrief = (comments: readonly Pick<MissionLineComment, 'path' | 'line' | 'oldSide' | 'quote' | 'body'>[]): string =>
  comments.map((c, i) => `${i + 1}. ${c.path}, ${c.oldSide ? 'the removed line' : `line ${c.line}`}: \`${c.quote.trim()}\`\n   ${c.body.replace(/\n/g, '\n   ')}`).join('\n');

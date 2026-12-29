/**
 * The mission engine: moves missions forward, one decision at a time.
 *
 * Plan → work → merge → tests → review → a person. Every decision is code reading the
 * database, never a model's say-so, and every state is stored before the next one starts.
 * A server that stops mid-mission leaves a lease that lapses, and another (or the same one,
 * restarted) carries on from the stored state.
 */
import { randomUUID } from 'node:crypto';
import { MissionStatus, MissionStepKind, MissionStepStatus, Prisma, RunStatus, type AgentRun, type Mission, type MissionStep } from '@prisma/client';
import prisma from '../../config/database';
import { logger } from '../../lib/logger';
import { createRun, transitionRun } from '../../services/agentRun.service';
import { resolveEffectivePolicy } from '../../services/agentPolicy.service';
import { followWork } from '../../services/cardMoves';
import { tellOverseer } from '../../services/overseer.service';
import { OPEN } from '../agent-runtime/conversation';
import { cancelRun, pauseRun, resumeRun } from '../agent-runtime/runOrchestrator';
import { withoutWaiting } from './missionAccess';
import { extractJson, fixer, normalisePlan, reviewers, type CrewMember } from './plan';
import { missionTokens, type StepResult } from './missionRun';
import { branchSha, failureReasons, listFiles, mergeStep, missingFiles, missionBranch, prepareWorkspace, runChecks, type Checks, type MissionWorkspace } from './missionWorkspace';

const LEASE_MS = 60_000;
const TICK_MS = 1_500;
/** Tries for one step, counting the first. */
export const MAX_ATTEMPTS = 3;
/** Rounds of fixing what the tests or reviewers found, before a person is asked. */
export const MAX_FIX_ROUNDS = 2;

export const RUN_LIVE: ReadonlySet<RunStatus> = new Set([RunStatus.QUEUED, RunStatus.RUNNING, RunStatus.PAUSED, RunStatus.AWAITING_INPUT, RunStatus.BLOCKED]);
const WORK_KINDS: ReadonlySet<MissionStepKind> = new Set([MissionStepKind.WORK, MissionStepKind.FIX]);

type Step = MissionStep & { runs: AgentRun[] };
type Full = Mission & { steps: Step[] };

export async function note(missionId: string, type: string, message: string, agentId?: string | null, data?: Prisma.InputJsonValue): Promise<void> {
  await prisma.missionEvent.create({ data: { missionId, type, message, agentId: agentId ?? null, ...(data !== undefined ? { data } : {}) } });
}

const crewOf = (m: Mission): CrewMember[] => m.crew as unknown as CrewMember[];
const nameOf = (m: Mission, agentId: string): string => crewOf(m).find((c) => c.agentId === agentId)?.name ?? 'An agent';
const result = (s: MissionStep): StepResult => (s.result ?? {}) as StepResult;

async function load(id: string): Promise<Full> {
  return prisma.mission.findUniqueOrThrow({ where: { id }, include: { steps: { orderBy: { position: 'asc' }, include: { runs: { orderBy: { createdAt: 'desc' } } } } } });
}

/** Change status only from the status that was read, so a cancel always wins. */
async function move(m: Mission, to: MissionStatus, data: Prisma.MissionUncheckedUpdateManyInput = {}): Promise<boolean> {
  const { count } = await prisma.mission.updateMany({ where: { id: m.id, status: m.status }, data: { status: to, ...data } });
  return count === 1;
}

async function block(m: Mission, reason: string, agentId?: string): Promise<false> {
  if (await move(m, MissionStatus.BLOCKED, { blockedReason: reason })) {
    await note(m.id, 'blocked', reason, agentId);
    await tell(m, 'agent_needs_you', 'A mission is stuck', reason);
  }
  return false;
}

const leadOf = (m: Mission): CrewMember => crewOf(m).find((c) => c.isLead) ?? crewOf(m)[0];

/** Tell the person who asked for the mission and the one who oversees its lead. */
async function tell(m: Mission, type: 'agent_needs_you' | 'agent_work_ready', what: string, body: string): Promise<void> {
  await tellOverseer({ agentId: leadOf(m).agentId, projectId: m.projectId, alsoTell: m.createdById, type, title: `${what}: ${m.goal.split('\n')[0]}`, body, link: `/missions/${m.id}` })
    .catch((err) => logger.warn({ err, missionId: m.id }, '[missions] could not notify anyone'));
}

/** The card follows the mission, under its lead's permission. Never fails the mission; says so when it stays put. */
async function moveCard(m: Mission, runTo: RunStatus): Promise<void> {
  const out = await followWork({ taskId: m.taskId, runTo, agentId: leadOf(m).agentId, missionId: m.id }).catch((err: Error) => ({ moved: false as const, why: err.message }));
  if (!out.moved && !/already there/.test(out.why)) await note(m.id, 'card', `The card stays where it is: ${out.why}`);
}

/** Why no more work may start, or null. */
async function overLimit(m: Full): Promise<string | null> {
  const runs = m.steps.reduce((n, s) => n + s.runs.length, 0);
  if (runs >= m.maxRuns) return `The mission reached its limit of ${m.maxRuns} agent runs.`;
  if ((await missionTokens(m.id)) >= m.maxTokens) return `The mission reached its limit of ${m.maxTokens.toLocaleString('en-US')} tokens.`;
  if (m.startedAt && Date.now() - m.startedAt.getTime() > m.maxMinutes * 60_000) return `The mission reached its limit of ${m.maxMinutes} minutes.`;
  return null;
}

async function startRun(m: Full, step: Step): Promise<void> {
  const run = await createRun({ taskId: m.taskId, agentId: step.agentId, adapterId: 'native', missionStepId: step.id, requestedById: m.createdById });
  if (step.kind === MissionStepKind.PLAN) await note(m.id, 'planning', `${nameOf(m, step.agentId)} is planning the work.`, step.agentId, { runId: run.id });
  else await note(m.id, 'started', `${nameOf(m, step.agentId)} started "${step.title}".`, step.agentId, { runId: run.id, step: step.key });
}

/** Start a step. Returns false when the mission had to stop instead. */
async function dispatch(m: Full, step: Step): Promise<boolean> {
  const limit = await overLimit(m);
  if (limit) return block(m, limit);
  const agent = await prisma.user.findUnique({ where: { id: step.agentId }, select: { isActive: true, agentActive: true } });
  if (!agent?.isActive || !agent.agentActive || !(await resolveEffectivePolicy(step.agentId)).enabled) {
    return block(m, `${nameOf(m, step.agentId)} is switched off and cannot do "${step.title}".`, step.agentId);
  }
  // The claim and the count go together, so a crash here is seen as "one run short" and repaired.
  const { count } = await prisma.missionStep.updateMany({
    where: { id: step.id, status: MissionStepStatus.PENDING },
    data: { status: MissionStepStatus.RUNNING, attempts: { increment: 1 }, startedAt: step.startedAt ?? new Date(), error: null, result: Prisma.DbNull },
  });
  if (count) await startRun(m, step);
  return true;
}

async function finish(step: Step, status: MissionStepStatus, data: Prisma.MissionStepUncheckedUpdateManyInput = {}): Promise<void> {
  await prisma.missionStep.updateMany({ where: { id: step.id }, data: { status, endedAt: new Date(), ...data } });
}

/** Try again, or stop and ask when the tries are used up. */
async function retry(m: Full, step: Step, why: string, brief?: string): Promise<boolean> {
  if (step.attempts < MAX_ATTEMPTS) {
    await prisma.missionStep.update({ where: { id: step.id }, data: { status: MissionStepStatus.PENDING, error: why, ...(brief ? { brief } : {}) } });
    await note(m.id, 'retry', `${nameOf(m, step.agentId)} will try "${step.title}" again: ${why}`, step.agentId);
    return true;
  }
  await finish(step, MissionStepStatus.FAILED, { error: why });
  return block(m, `${nameOf(m, step.agentId)} could not finish "${step.title}" after ${step.attempts} tries. ${why}`, step.agentId);
}

/** Look at a running step's run. True = something changed. */
async function settle(m: Full, step: Step): Promise<boolean> {
  const run = step.runs[0];
  if (step.runs.length < step.attempts) {
    await startRun(m, step); // the server stopped between claiming the step and starting it
    return true;
  }
  if (!run || RUN_LIVE.has(run.status)) return false;
  // Finished, but its server is still cleaning up.
  if (run.claimedBy && run.leaseExpiresAt && run.leaseExpiresAt > new Date()) return false;

  if (run.status === RunStatus.CANCELLED) {
    await finish(step, MissionStepStatus.FAILED, { error: 'Cancelled' });
    return block(m, `${nameOf(m, step.agentId)}'s work on "${step.title}" was cancelled.`, step.agentId);
  }
  if (run.status === RunStatus.FAILED) {
    if (/honeypot/i.test(run.error ?? '')) {
      await finish(step, MissionStepStatus.FAILED, { error: run.error });
      return block(m, run.error!, step.agentId); // never retried: something was wrong, not unlucky
    }
    if (step.kind === MissionStepKind.PLAN && step.attempts >= 2) return acceptPlan(m, step, null);
    return retry(m, step, run.error ?? 'The run failed.');
  }

  const r = result(step);
  if (r.runId !== run.id) return retry(m, step, 'Its result was not saved.');
  if (run.status === RunStatus.AWAITING_REVIEW) await transitionRun(run.id, RunStatus.SUCCEEDED);

  if (step.kind === MissionStepKind.PLAN) return acceptPlan(m, step, r.proposal ?? null);
  if (step.kind === MissionStepKind.REVIEW) return acceptReview(m, step, r);
  return acceptWork(m, step, r);
}

async function acceptPlan(m: Full, step: Step, proposal: string | null): Promise<boolean> {
  const crew = crewOf(m);
  const plan = normalisePlan(proposal ? extractJson(proposal) : null, m.goal, crew);
  if (!plan.steps.length) return block(m, 'Nobody on this team is allowed to change files. Add someone who is, or change an agent\'s permissions.');
  const reviewing = reviewers(crew, new Set(plan.steps.map((s) => s.agentId)));
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.mission.updateMany({ where: { id: m.id, status: MissionStatus.PLANNING }, data: { status: m.approvePlan ? MissionStatus.PLAN_READY : MissionStatus.RUNNING } });
    if (!count) return;
    await tx.missionStep.update({ where: { id: step.id }, data: { status: MissionStepStatus.DONE, endedAt: new Date() } });
    await tx.missionStep.createMany({
      data: [
        ...plan.steps.map((s, i) => ({ missionId: m.id, position: i + 1, key: s.key, title: s.title, brief: s.brief, agentId: s.agentId, dependsOn: s.dependsOn, files: s.files })),
        ...reviewing.map((c, i) => ({ missionId: m.id, position: 100 + i, key: `review-${i + 1}`, kind: MissionStepKind.REVIEW, title: 'Review the work', brief: 'Review the finished work against the goal.', agentId: c.agentId })),
      ],
    });
    await tx.missionEvent.create({ data: { missionId: m.id, type: 'plan', agentId: step.agentId, message: `${nameOf(m, step.agentId)} planned ${plan.steps.length} step${plan.steps.length === 1 ? '' : 's'}.${plan.notes.length ? ` ${plan.notes.join(' ')}` : ''}` } });
  });
  return true;
}

const NOTE = '\n\nNote from Lumey: ';
/** The brief with one note for the next try, in place of an earlier one. */
const withNote = (brief: string, note: string) => `${brief.split(NOTE)[0]}${NOTE}${note}`;

async function acceptWork(m: Full, step: Step, r: StepResult): Promise<boolean> {
  const who = nameOf(m, step.agentId);
  if (!r.sha) {
    if (r.unfinished) return retry(m, step, 'It stopped before changing anything.');
    const { files } = await listFiles(m.workspace as unknown as MissionWorkspace, m.branch!, 20_000);
    const missing = missingFiles(step.files, files);
    if (missing.length) return retry(m, step, `It said it was done, but ${missing.join(', ')} does not exist.`);
    // Somebody asked for a change. Small models say they made one when they did not, so their word is not enough.
    if (step.kind === MissionStepKind.FIX && step.attempts < 2) {
      return retry(m, step, 'It said it was done, but no file changed.', withNote(step.brief, 'you worked on this before and no file changed. If something has to change, change the file now with your tools. If nothing has to change, say why.'));
    }
    await finish(step, MissionStepStatus.DONE);
    await note(m.id, 'finished', `${who} finished "${step.title}" without changing any files.`, step.agentId);
    return true;
  }
  const merged = await mergeStep(m.workspace as unknown as MissionWorkspace, m.branch!, r.sha, `${step.title} (${who})`);
  if (!merged.ok) {
    const files = merged.conflicts.join(', ') || 'some files';
    return retry(m, step, `A teammate changed the same lines in ${files}.`, withNote(step.brief, `a teammate has since changed ${files}. Read the current version first and fit your work into it.`));
  }
  await finish(step, MissionStepStatus.DONE);
  const n = r.changedFiles?.length ?? 0;
  await note(m.id, 'finished', `${who} finished "${step.title}": ${n} file${n === 1 ? '' : 's'} changed.${r.unfinished ? ' It ran into a limit, so check this part closely.' : ''}`, step.agentId, { files: r.changedFiles ?? [] });
  return true;
}

async function acceptReview(m: Full, step: Step, r: StepResult): Promise<boolean> {
  const who = nameOf(m, step.agentId);
  if (r.verdict === 'none' && step.attempts < 2) return retry(m, step, 'It gave no clear verdict.');
  await finish(step, MissionStepStatus.DONE);
  const said = r.verdict === 'approve' ? 'approved the work' : r.verdict === 'request_changes' ? 'asked for changes' : 'gave no verdict, which does not count as approval';
  await note(m.id, 'review', `${who} ${said}.${r.report ? ` ${r.report}` : ''}`, step.agentId, { verdict: r.verdict ?? 'none', issues: r.issues ?? [] });
  return true;
}

/** Give a problem to someone who can fix it. False when the rounds are used up. */
async function addFix(m: Full, title: string, brief: string): Promise<boolean> {
  if (m.fixRounds >= MAX_FIX_ROUNDS) return false;
  const who = fixer(crewOf(m));
  if (!who) return false;
  const round = m.fixRounds + 1;
  const fixes = m.steps.filter((s) => s.kind === MissionStepKind.FIX).length + 1;
  await prisma.$transaction([
    prisma.mission.update({ where: { id: m.id }, data: { fixRounds: round, checks: Prisma.DbNull } }),
    prisma.missionStep.create({ data: { missionId: m.id, position: 10 + fixes, key: `fix-${fixes}`, kind: MissionStepKind.FIX, title, brief, agentId: who.agentId } }),
    prisma.missionEvent.create({ data: { missionId: m.id, type: 'fix', agentId: who.agentId, message: `${who.name} is fixing it: ${title} (round ${round} of ${MAX_FIX_ROUNDS}).` } }),
  ]);
  return true;
}

/** Someone wrote to an agent in its last moments, so it never read it. It gets one more step to do what they ask. */
async function hearLateMessages(m: Full): Promise<boolean> {
  const open = await prisma.agentMessage.findMany({ where: { missionId: m.id, ...OPEN }, orderBy: { createdAt: 'asc' }, select: { id: true, agentId: true, createdAt: true } });
  const earlier = m.steps.filter((s) => s.key.startsWith('message-'));
  for (const agentId of new Set(open.map((o) => o.agentId))) {
    const mine = open.filter((o) => o.agentId === agentId);
    const had = earlier.filter((s) => s.agentId === agentId).at(-1);
    // A step was made for these and they are still unread. Say so instead of trying for ever.
    const ignored = mine.filter((o) => had && had.createdAt > o.createdAt).map((o) => o.id);
    if (ignored.length) await prisma.agentMessage.updateMany({ where: { id: { in: ignored }, ...OPEN }, data: { problem: `${nameOf(m, agentId)} finished without reading this. Ask for changes when the mission is ready.` } });
    if (ignored.length === mine.length) continue;
    const n = earlier.length + 1;
    await prisma.$transaction([
      prisma.missionStep.create({ data: {
        missionId: m.id, position: 10 + m.steps.filter((s) => s.kind === MissionStepKind.FIX).length + 1, key: `message-${n}`, kind: MissionStepKind.FIX, agentId, title: 'Act on a message',
        brief: 'You had just finished your part when a person wrote to you. Their message is in this conversation. Do what it asks in the current files, and answer it. If it only asks something, answer and change nothing.',
      } }),
      prisma.missionEvent.create({ data: { missionId: m.id, type: 'message', agentId, message: `${nameOf(m, agentId)} goes back to work: a message came in as it finished.` } }),
    ]);
    return true; // one at a time, so that two of them never get the same key
  }
  return false;
}

/** One decision. True = look again straight away; false = wait for something to happen. */
async function step(m: Full, signal: AbortSignal): Promise<boolean> {
  if (m.status === MissionStatus.PLANNING && !m.workspace) {
    const ws = await prepareWorkspace(m);
    const lead = leadOf(m);
    await prisma.$transaction([
      prisma.mission.update({ where: { id: m.id }, data: { workspace: ws as unknown as Prisma.InputJsonValue, branch: missionBranch(m.id), startedAt: new Date() } }),
      prisma.missionStep.create({ data: { missionId: m.id, position: 0, key: 'plan', kind: MissionStepKind.PLAN, title: 'Plan the work', brief: m.goal, agentId: lead.agentId } }),
    ]);
    await moveCard(m, RunStatus.RUNNING);
    return true;
  }

  for (const s of m.steps) {
    if (s.status === MissionStepStatus.RUNNING && (await settle(m, s))) return true;
  }
  const fresh = await prisma.mission.findUniqueOrThrow({ where: { id: m.id }, select: { status: true } });
  if (fresh.status !== m.status) return false;

  const done = new Set(m.steps.filter((s) => s.status === MissionStepStatus.DONE || s.status === MissionStepStatus.SKIPPED).map((s) => s.key));
  const work = m.steps.filter((s) => s.kind !== MissionStepKind.REVIEW);
  const running = m.steps.some((s) => s.status === MissionStepStatus.RUNNING);
  const ready = work.filter((s) => s.status === MissionStepStatus.PENDING && s.dependsOn.every((k) => done.has(k)));
  for (const s of ready) if (!(await dispatch(m, s))) return false;
  if (ready.length || running) return false;
  if (m.status !== MissionStatus.RUNNING) return false;
  if (work.some((s) => !done.has(s.key))) return block(m, 'A step that others wait for did not finish.');

  if (await hearLateMessages(m)) return true;

  // All the work is in. The platform runs the tests itself.
  const ws = m.workspace as unknown as MissionWorkspace;
  const sha = await branchSha(ws, m.branch!);
  let checks = m.checks as unknown as Checks | null;
  if (checks?.sha !== sha) {
    await note(m.id, 'checking', 'Lumey is running the project\'s tests.');
    checks = await runChecks(ws, m.taskId, m.branch!, signal);
    if (signal.aborted) return false;
    await prisma.mission.update({ where: { id: m.id }, data: { checks: checks as unknown as Prisma.InputJsonValue } });
    await note(m.id, 'checks', checks.command === null ? checks.output : `Tests ${checks.passed ? 'passed' : 'failed'} (${checks.command}).`, null, { passed: checks.passed });
    return true;
  }
  if (checks.passed === false) {
    const reasons = failureReasons(checks.output);
    const brief = `The project's tests fail. Find the cause and fix it. Fix the code when the code is wrong; change a test only when the test itself contradicts the goal.\n\nCommand: ${checks.command}\n${reasons.length ? `What it says:\n${reasons.map((r) => `- ${r}`).join('\n')}\n\n` : ''}Output:\n${checks.output.slice(-2_500)}`;
    if (await addFix(m, 'Make the tests pass', brief)) return true;
    return block(m, `The tests still fail after ${m.fixRounds} round${m.fixRounds === 1 ? '' : 's'} of fixes.`);
  }

  // Then people who did not write it review it: those who never looked, and those who asked for changes.
  const authors = new Set(m.steps.filter((s) => WORK_KINDS.has(s.kind)).map((s) => s.agentId));
  const reviews = m.steps.filter((s) => s.kind === MissionStepKind.REVIEW);
  const pending = reviews.filter((s) => s.status === MissionStepStatus.PENDING);
  for (const s of pending) {
    if (authors.has(s.agentId)) {
      await finish(s, MissionStepStatus.SKIPPED, { error: 'Skipped: this agent has since worked on the change itself.' });
      return true;
    }
    if (!(await dispatch(m, s))) return false;
  }
  if (pending.length) return false;

  const last = [...new Map(reviews.filter((s) => s.status === MissionStepStatus.DONE).map((s) => [s.agentId, s])).values()];
  const unhappy = last.filter((s) => result(s).verdict === 'request_changes');
  const outdated = unhappy.filter((s) => result(s).reviewedSha !== sha);
  if (outdated.length) {
    await prisma.missionStep.createMany({
      data: outdated.map((s, i) => ({ missionId: m.id, position: 100 + reviews.length + i, key: `review-${reviews.length + i + 1}`, kind: MissionStepKind.REVIEW, title: 'Review the fixes', brief: s.brief, agentId: s.agentId })),
    });
    return true;
  }
  if (unhappy.length) {
    const issues = unhappy.flatMap((s) => (result(s).issues ?? []).map((i) => `- ${nameOf(m, s.agentId)}: ${i}`)).join('\n');
    if (await addFix(m, 'Address the review', `Reviewers asked for these changes. Make the ones that are right, and say why if one is not.\n${issues}`)) return true;
  }
  return conclude(m, last, checks, sha);
}

/** Everything ran. Say plainly what is proven and what is not, and hand over to a person. */
async function conclude(m: Full, reviews: Step[], checks: Checks, sha: string): Promise<false> {
  const ws = m.workspace as unknown as MissionWorkspace;
  const by = (v: string) => reviews.filter((s) => result(s).verdict === v).map((s) => nameOf(m, s.agentId));
  const [yes, no, none] = [by('approve'), by('request_changes'), by('none')];
  // Only what is new since the person last looked: they were told about the rest then.
  const told = await prisma.missionEvent.findFirst({ where: { missionId: m.id, type: 'ready' }, orderBy: { at: 'desc' }, select: { at: true } });
  const idle = m.steps.filter((s) => WORK_KINDS.has(s.kind) && s.status === MissionStepStatus.DONE && result(s).runId && !result(s).sha && (!told || (s.endedAt && s.endedAt > told.at)));
  const lines = [
    ...idle.map((s) => `NOTHING CHANGED in "${s.title}", whatever ${nameOf(m, s.agentId)} says about it.`),
    sha === ws.baseSha ? 'No files were changed.' : null,
    checks.command === null ? 'NOT TESTED: the project has no tests.' : `The tests pass (${checks.command}).`,
    ...reviews.flatMap((s) => {
      const e = result(s).examples;
      return e ? [`${e.ran - e.wrong.length} of ${e.ran} examples made from the goal agree.${e.wrong.length ? ` PLEASE CHECK: ${e.wrong.join('; ')}.` : ''}`] : [];
    }),
    yes.length ? `Approved by ${yes.join(' and ')}.` : null,
    no.length ? `NOT RESOLVED: ${no.join(' and ')} still asked for changes.` : null,
    none.length ? `NOT REVIEWED: ${none.join(' and ')} gave no verdict.` : null,
    !reviews.length ? 'NOT REVIEWED: nobody on the team was free to review it.' : null,
  ].filter(Boolean);
  const summary = lines.join(' ');
  if (await move(m, MissionStatus.AWAITING_REVIEW, { summary })) {
    await note(m.id, 'ready', `The mission is ready for you. ${summary}`);
    await moveCard(m, RunStatus.AWAITING_REVIEW);
    await tell(m, 'agent_work_ready', 'A mission is ready for you', summary);
  }
  return false;
}

export class MissionEngine {
  private readonly id = `missions-${randomUUID().slice(0, 8)}`;
  private timer: NodeJS.Timeout | null = null;
  private readonly busy = new Map<string, { abort: AbortController; done: Promise<void> }>();
  private stopping = false;

  start(): void {
    if (this.timer) return;
    this.stopping = false;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const b of this.busy.values()) b.abort.abort();
    await Promise.allSettled([...this.busy.values()].map((b) => b.done));
  }

  /** Every mission that may be able to move. Public so tests can drive it by hand. */
  async tick(): Promise<void> {
    if (this.stopping) return;
    try {
      const due = await prisma.mission.findMany({
        where: { status: { in: [MissionStatus.PLANNING, MissionStatus.RUNNING] }, OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }] },
        select: { id: true }, orderBy: { updatedAt: 'asc' }, take: 20,
      });
      for (const { id } of due) this.kick(id);
    } catch (err) {
      logger.warn({ err }, '[missions] could not look for work; trying again shortly');
    }
  }

  kick(id: string): Promise<void> {
    const current = this.busy.get(id);
    if (current) return current.done;
    if (this.stopping) return Promise.resolve();
    const abort = new AbortController();
    const done = this.advance(id, abort).catch((err) => logger.error({ err, missionId: id }, '[missions] could not advance a mission')).finally(() => this.busy.delete(id));
    this.busy.set(id, { abort, done });
    return done;
  }

  /** Stop work this process is doing on a mission, such as a long test run. */
  interrupt(id: string): void {
    this.busy.get(id)?.abort.abort();
  }

  private async advance(id: string, abort: AbortController): Promise<void> {
    const until = () => new Date(Date.now() + LEASE_MS);
    const { count } = await prisma.mission.updateMany({
      where: { id, status: { in: [MissionStatus.PLANNING, MissionStatus.RUNNING] }, OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }] },
      data: { leaseOwner: this.id, leaseUntil: until() },
    });
    if (!count) return;
    const beat = setInterval(() => {
      void prisma.mission.updateMany({ where: { id, leaseOwner: this.id }, data: { leaseUntil: until() } }).then((r) => { if (!r.count) abort.abort(); }, () => undefined);
    }, LEASE_MS / 3);
    try {
      // Bounded: a mission has a handful of steps, so more decisions than this means a loop.
      for (let i = 0; i < 100 && !abort.signal.aborted; i++) {
        const m = await load(id);
        if (m.status !== MissionStatus.PLANNING && m.status !== MissionStatus.RUNNING) break;
        if (!(await step(m, abort.signal))) break;
      }
    } catch (err) {
      const m = await load(id).catch(() => null);
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ err, missionId: id }, '[missions] a mission stopped on an error');
      if (m && !abort.signal.aborted) await block(m, `Something went wrong: ${message}`);
    } finally {
      clearInterval(beat);
      await prisma.mission.updateMany({ where: { id, leaseOwner: this.id }, data: { leaseOwner: null, leaseUntil: null } }).catch(() => undefined);
    }
  }
}

export const missionEngine = new MissionEngine();

const liveRuns = (m: Full) => m.steps.filter((s) => s.status === MissionStepStatus.RUNNING).flatMap((s) => s.runs.filter((r) => RUN_LIVE.has(r.status)));

export async function pauseMission(id: string): Promise<boolean> {
  const m = await load(id);
  if (m.status !== MissionStatus.RUNNING || !(await move(m, MissionStatus.PAUSED))) return false;
  await note(id, 'paused', 'The mission is paused.');
  await Promise.allSettled(liveRuns(m).filter((r) => r.status === RunStatus.RUNNING).map((r) => pauseRun(r.id)));
  return true;
}

export async function resumeMission(id: string): Promise<boolean> {
  const m = await load(id);
  if (m.status !== MissionStatus.PAUSED || !(await move(m, MissionStatus.RUNNING, withoutWaiting(m)))) return false;
  await note(id, 'resumed', 'The mission continues.');
  await Promise.allSettled(liveRuns(m).filter((r) => r.status === RunStatus.PAUSED).map((r) => resumeRun(r.id)));
  void missionEngine.kick(id);
  return true;
}

export async function cancelMission(id: string): Promise<boolean> {
  const { count } = await prisma.mission.updateMany({
    where: { id, status: { notIn: [MissionStatus.COMPLETED, MissionStatus.CANCELLED] } },
    data: { status: MissionStatus.CANCELLED, endedAt: new Date(), blockedReason: null },
  });
  if (!count) return false;
  missionEngine.interrupt(id);
  await note(id, 'cancelled', 'The mission was cancelled.');
  const m = await load(id);
  await Promise.allSettled(liveRuns(m).map((r) => cancelRun(r.id)));
  await prisma.missionStep.updateMany({ where: { missionId: id, status: { in: [MissionStepStatus.PENDING, MissionStepStatus.RUNNING] } }, data: { status: MissionStepStatus.SKIPPED, endedAt: new Date() } });
  return true;
}


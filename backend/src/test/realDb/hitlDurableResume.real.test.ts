/**
 * HITL DURABLE re-enqueue — the other half of restart resume. hitlRecovery
 * proves a parked run SURVIVES a restart (boot recovery leaves it alone); this
 * proves the human action then RE-ENQUEUES it correctly from its stored
 * transcript, against a real Postgres and the real orchestrator paths
 * (answerClarification / decideApproval durable branches).
 *
 * These are the paths the audit flagged as the #1 risk (critical, ~30% covered,
 * only unit-mocked). Here they run for real: a stored transcript parked on
 * `ask_human` (clarification) or a single gated call (approval), no live loop in
 * the process (so the durable branch is taken), and we assert the exact state
 * machine outcome — folded answer, recorded decision, AWAITING_INPUT→QUEUED,
 * lease cleared — plus the safety refusals.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { RunStatus } from '@prisma/client';
import { getTestPrisma, prepareSchema, resetDb, disconnectTestPrisma, ensureTestOrg } from './harness';
import { answerClarification, decideApproval } from '../../modules/agent-runtime/runOrchestrator';
import { STEP_UP_ACTION } from '../../modules/agent-runtime/runtime/loop/loopController';
import { latestDecision } from '../../services/runApproval.service';
import { getTranscript, saveTranscript } from '../../services/runTranscript.service';
import type { ChatMessage } from '../../modules/agent-runtime/runtime/model/types';

const prisma = getTestPrisma();

beforeAll(async () => { await prepareSchema(); });
beforeEach(async () => { await resetDb(); });
afterAll(async () => { await disconnectTestPrisma(); });

let seq = 0;

async function boot() {
  const orgId = await ensureTestOrg();
  const agent = await prisma.user.create({
    data: { email: `dur-${seq++}@lumey.in`, name: 'A', passwordHash: 'x', role: 'ENGINEER', organizationId: orgId },
  });
  const project = await prisma.project.create({
    data: { organizationId: orgId, name: 'P', slug: `p-${seq++}`, category: 'PLATFORM', phase: 'DEVELOPMENT' },
  });
  return { orgId, agentId: agent.id, projectId: project.id };
}

/** An AWAITING_INPUT run with NO live lease (orphaned by a "restart"). */
async function parkedRun(ctx: { orgId: string; agentId: string; projectId: string }) {
  const task = await prisma.task.create({
    data: { title: 'T', projectId: ctx.projectId, status: 'TODO', priority: 'P2', creatorId: ctx.agentId, taskNumber: ++seq },
  });
  return prisma.agentRun.create({
    data: {
      taskId: task.id, agentId: ctx.agentId, organizationId: ctx.orgId, projectId: ctx.projectId,
      status: RunStatus.AWAITING_INPUT, adapterId: 'reference', leaseExpiresAt: null, claimedBy: null,
    },
  });
}

async function storeTranscript(runId: string, messages: ChatMessage[]) {
  await prisma.runTranscript.create({
    data: { runId, messages: messages as unknown as object, turns: 1, revisions: 0, inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  });
}

/** A parked assistant turn: tool calls with no results yet (the transcript park shape). */
function parkOn(...calls: Array<{ id: string; name: string; args?: string }>): ChatMessage[] {
  return [
    { role: 'user', content: 'do the thing' },
    { role: 'assistant', content: '', toolCalls: calls.map((c) => ({ id: c.id, name: c.name, arguments: c.args ?? '{}' })) },
  ];
}

async function statusOf(id: string): Promise<RunStatus> {
  return (await prisma.agentRun.findUnique({ where: { id }, select: { status: true } }))!.status;
}

describe('durable clarification resume', () => {
  it('folds the answer into the transcript and re-enqueues AWAITING_INPUT→QUEUED', async () => {
    const ctx = await boot();
    const run = await parkedRun(ctx);
    await storeTranscript(run.id, parkOn({ id: 'call_1', name: 'ask_human', args: '{"question":"which env?"}' }));
    const clar = await prisma.runClarificationRequest.create({ data: { runId: run.id, question: 'which env?', status: 'PENDING' } });

    await answerClarification({ clarificationId: clar.id, answer: 'staging', userId: ctx.agentId });

    // Run re-queued, lease clear.
    expect(await statusOf(run.id)).toBe(RunStatus.QUEUED);
    const after = await prisma.agentRun.findUnique({ where: { id: run.id }, select: { claimedBy: true, leaseExpiresAt: true } });
    expect(after!.claimedBy).toBeNull();
    expect(after!.leaseExpiresAt).toBeNull();
    // Clarification recorded.
    const clarAfter = await prisma.runClarificationRequest.findUnique({ where: { id: clar.id }, select: { status: true, answer: true } });
    expect(clarAfter!.status).toBe('ANSWERED');
    expect(clarAfter!.answer).toBe('staging');
    // The answer is folded into the transcript as the ask_human tool result, so
    // the rehydrated loop sees a complete conversation.
    const t = await prisma.runTranscript.findUnique({ where: { runId: run.id } });
    const msgs = t!.messages as unknown as ChatMessage[];
    const last = msgs[msgs.length - 1];
    expect(last.role).toBe('tool');
    expect(last.toolCallId).toBe('call_1');
    expect(last.content).toBe('staging');
  });

  it('self-heals a crash between record and re-enqueue (answer ANSWERED, run still AWAITING_INPUT)', async () => {
    const ctx = await boot();
    const run = await parkedRun(ctx);
    await storeTranscript(run.id, parkOn({ id: 'call_1', name: 'ask_human' }));
    // Simulate the crash aftermath: the row was already marked ANSWERED but the
    // run never got re-enqueued.
    const clar = await prisma.runClarificationRequest.create({
      data: { runId: run.id, question: 'q', status: 'ANSWERED', answer: 'prod', answeredById: ctx.agentId, answeredAt: new Date() },
    });

    // Retrying the answer must FINISH the job (re-enqueue), not dead-end.
    await answerClarification({ clarificationId: clar.id, answer: 'prod', userId: ctx.agentId });
    expect(await statusOf(run.id)).toBe(RunStatus.QUEUED);
  });
});

describe('durable approval resume', () => {
  it('records the verdict and re-enqueues when parked on exactly one gated call', async () => {
    const ctx = await boot();
    const run = await parkedRun(ctx);
    await storeTranscript(run.id, parkOn({ id: 'call_pr', name: 'open_pr' }));
    const appr = await prisma.runApprovalRequest.create({ data: { runId: run.id, action: 'open_pr', summary: 'open the PR', status: 'PENDING' } });

    await decideApproval({ approvalId: appr.id, approved: true, userId: ctx.agentId });

    expect(await statusOf(run.id)).toBe(RunStatus.QUEUED);
    const apprAfter = await prisma.runApprovalRequest.findUnique({ where: { id: appr.id }, select: { status: true } });
    expect(apprAfter!.status).toBe('APPROVED');
    const after = await prisma.agentRun.findUnique({ where: { id: run.id }, select: { leaseExpiresAt: true } });
    expect(after!.leaseExpiresAt).toBeNull();
  });

  it('REFUSES durable resume when the turn parked on more than the gated call (unsafe to re-drive)', async () => {
    const ctx = await boot();
    const run = await parkedRun(ctx);
    // The turn made the gated open_pr call AND another tool call — its result was
    // never persisted, so re-driving would be unsafe.
    await storeTranscript(run.id, parkOn({ id: 'call_pr', name: 'open_pr' }, { id: 'call_x', name: 'bash' }));
    const appr = await prisma.runApprovalRequest.create({ data: { runId: run.id, action: 'open_pr', summary: 'x', status: 'PENDING' } });

    await expect(decideApproval({ approvalId: appr.id, approved: true, userId: ctx.agentId }))
      .rejects.toThrow(/single gated action/i);
    // Nothing moved — still parked, still pending.
    expect(await statusOf(run.id)).toBe(RunStatus.AWAITING_INPUT);
    const apprAfter = await prisma.runApprovalRequest.findUnique({ where: { id: appr.id }, select: { status: true } });
    expect(apprAfter!.status).toBe('PENDING');
  });

  it('a rejected action also re-enqueues (the loop applies the refusal on resume)', async () => {
    const ctx = await boot();
    const run = await parkedRun(ctx);
    await storeTranscript(run.id, parkOn({ id: 'call_pr', name: 'open_pr' }));
    const appr = await prisma.runApprovalRequest.create({ data: { runId: run.id, action: 'open_pr', summary: 'x', status: 'PENDING' } });

    await decideApproval({ approvalId: appr.id, approved: false, reason: 'not yet', userId: ctx.agentId });
    expect(await statusOf(run.id)).toBe(RunStatus.QUEUED);
    const apprAfter = await prisma.runApprovalRequest.findUnique({ where: { id: appr.id }, select: { status: true, reason: true } });
    expect(apprAfter!.status).toBe('REJECTED');
    expect(apprAfter!.reason).toBe('not yet');
  });
});

describe('durable answer to "continue on the API model?"', () => {
  it.each([true, false])('re-queues the run and remembers the answer (approved: %s)', async (approved) => {
    const ctx = await boot();
    const run = await parkedRun(ctx);
    await storeTranscript(run.id, [{ role: 'user', content: 'go' }, { role: 'assistant', content: 'stuck' }]);
    const ask = await prisma.runApprovalRequest.create({ data: { runId: run.id, action: STEP_UP_ACTION, summary: 'Continue?', status: 'PENDING' } });
    expect(await latestDecision(run.id, STEP_UP_ACTION)).toBeNull();
    await decideApproval({ approvalId: ask.id, approved, userId: ctx.agentId });
    expect(await statusOf(run.id)).toBe(RunStatus.QUEUED);
    expect(await latestDecision(run.id, STEP_UP_ACTION)).toBe(approved);
  });

  it('a stored transcript keeps its count of reused tokens', async () => {
    const run = await parkedRun(await boot());
    const usage = { inputTokens: 100, outputTokens: 5, totalTokens: 105, cachedInputTokens: 80 };
    await saveTranscript(run.id, { messages: [{ role: 'user', content: 'go' }], turns: 1, revisions: 0, usage });
    expect(await getTranscript(run.id)).toMatchObject(usage);
  });
});

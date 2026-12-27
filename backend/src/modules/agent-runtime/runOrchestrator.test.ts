import './../../test/prismaMock';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { prismaMock } from '../../test/prismaMock';
import { RunStatus, UserType } from '@prisma/client';
import { NotFoundError, ValidationError, ConflictError } from '../../utils/errors';

const { createRunSpy, transitionRunSpy } = vi.hoisted(() => ({
  createRunSpy: vi.fn(),
  transitionRunSpy: vi.fn().mockResolvedValue({}),
}));
vi.mock('../../services/agentRun.service', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  createRun: createRunSpy,
  transitionRun: transitionRunSpy,
}));

// pause/resume require the run to be executing *in this process*; control that
// gate while keeping the real dispatchRun (startRun's tests exercise it).
const { isRunInflightSpy } = vi.hoisted(() => ({ isRunInflightSpy: vi.fn().mockReturnValue(true) }));
vi.mock('./runExecutor', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  isRunInflight: isRunInflightSpy,
}));

// answerClarification persists via the clarification service — stub it so the
// orchestrator test stays on the wake-the-loop + guard logic.
const { recordAnswerSpy } = vi.hoisted(() => ({
  recordAnswerSpy: vi.fn().mockResolvedValue({ runId: 'r1', taskId: 't1' }),
}));
vi.mock('../../services/runClarification.service', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  recordClarificationAnswer: recordAnswerSpy,
}));

const { recordDecisionSpy } = vi.hoisted(() => ({
  recordDecisionSpy: vi.fn().mockResolvedValue({ runId: 'r1', taskId: 't1' }),
}));
vi.mock('../../services/runApproval.service', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  recordApprovalDecision: recordDecisionSpy,
}));

// Observability: refused dispatches emit a metric. Spy on it to prove the
// readiness gate is observable, not silent.
const { recordDispatchRefusedSpy } = vi.hoisted(() => ({ recordDispatchRefusedSpy: vi.fn() }));
vi.mock('../../observability/metrics', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  recordDispatchRefused: recordDispatchRefusedSpy,
}));

// The durable resume path reads the stored transcript to decide whether an
// orphaned paused run can be rehydrated.
const { getTranscriptSpy, appendClarificationAnswerSpy } = vi.hoisted(() => ({
  getTranscriptSpy: vi.fn().mockResolvedValue(null),
  appendClarificationAnswerSpy: vi.fn().mockResolvedValue(true),
}));
vi.mock('../../services/runTranscript.service', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getTranscript: getTranscriptSpy,
  appendClarificationAnswer: appendClarificationAnswerSpy,
}));

import { startRun, cancelRun, pauseRun, resumeRun, answerClarification, decideApproval, resolveRunnerAgentId, stopAgentRuns } from './runOrchestrator';
import { registerAdapter } from './adapterRegistry';
import { nativeAdapter } from './adapters/native';
import type { RuntimeAdapter } from './runtimeAdapter';

// pause/resume are optional on the seam; the native adapter implements them, so
// spy through a Required view to satisfy the types.
const native = nativeAdapter as Required<RuntimeAdapter>;

/** A runtime with only the required parts: it cannot pause. */
const basic: RuntimeAdapter = { id: 'basic', capabilities: () => ({ selfHosted: true, memory: false, outcomes: false, multiAgent: false }), execute: async () => undefined, cancel: async () => undefined };
registerAdapter(basic);

beforeEach(() => {
  vi.clearAllMocks();
  isRunInflightSpy.mockReturnValue(true);
  getTranscriptSpy.mockResolvedValue(null);
  appendClarificationAnswerSpy.mockResolvedValue(true);
  prismaMock.task.findUnique.mockResolvedValue({
    id: 't1',
    title: 'Build login',
    description: null,
    // Ready by default (≥1 acceptance criterion) — the readiness gate is
    // exercised explicitly in its own tests; other cases assume a ready task.
    acceptanceCriteria: [{ text: 'login works' }],
    project: { organizationId: 'org-1' },
  } as never);
  prismaMock.modelProviderConfig.findMany.mockResolvedValue([] as never);
  process.env.LUMEY_LOCAL_MODEL = 'test-model';
  prismaMock.user.findUnique.mockResolvedValue({ userType: UserType.AGENT, organizationId: 'org-1', isActive: true, agentActive: true } as never);
  createRunSpy.mockResolvedValue({ id: 'r1' });
});

describe('choosing a runtime', () => {
  const savedEnv = { ...process.env };
  afterEach(() => { process.env = { ...savedEnv }; });

  function seedTaskAndAgent() {
    prismaMock.task.findUnique.mockResolvedValue({
      id: 't1', title: 'x', description: null, acceptanceCriteria: [{ text: 'done when x' }],
      project: { organizationId: 'org-1' },
    } as never);
    prismaMock.user.findUnique.mockResolvedValue({ userType: UserType.AGENT, organizationId: 'org-1', isActive: true, agentActive: true } as never);
    prismaMock.agentPolicy.findUnique.mockResolvedValue({ enabled: true } as never);
    prismaMock.modelProviderConfig.findMany.mockResolvedValue([] as never); // no DB providers
    createRunSpy.mockResolvedValue({ id: 'r1' });
  }

  it('picks native when a model provider is configured in env', async () => {
    seedTaskAndAgent();
    delete process.env.LUMEY_LOCAL_MODEL; delete process.env.LUMEY_SELFHOSTED_MODEL;
    process.env.LUMEY_FRONTIER_URL = 'https://x/v1';
    process.env.LUMEY_FRONTIER_API_KEY = 'k';
    process.env.LUMEY_FRONTIER_MODEL = 'm';
    await startRun({ taskId: 't1', agentId: 'a1' });
    expect(createRunSpy).toHaveBeenCalledWith(expect.objectContaining({ adapterId: 'native' }));
  });

  it('refuses to start, and creates no run, when no model is connected', async () => {
    seedTaskAndAgent();
    for (const k of ['LUMEY_LOCAL_MODEL','LUMEY_LOCAL_MODEL_URL','LUMEY_SELFHOSTED_MODEL','LUMEY_SELFHOSTED_URL','LUMEY_FRONTIER_URL','LUMEY_FRONTIER_API_KEY','LUMEY_FRONTIER_MODEL']) delete process.env[k];
    await expect(startRun({ taskId: 't1', agentId: 'a1' })).rejects.toThrow(/No model is connected/);
    expect(createRunSpy).not.toHaveBeenCalled();
  });

  it('an explicit adapterId always wins', async () => {
    seedTaskAndAgent();
    process.env.LUMEY_FRONTIER_URL = 'https://x/v1'; process.env.LUMEY_FRONTIER_API_KEY = 'k'; process.env.LUMEY_FRONTIER_MODEL = 'm';
    await startRun({ taskId: 't1', agentId: 'a1', adapterId: 'basic' });
    expect(createRunSpy).toHaveBeenCalledWith(expect.objectContaining({ adapterId: 'basic' }));
  });
});

describe('startRun', () => {
  it('enqueues a QUEUED run (does not execute inline — a worker drains it)', async () => {
    // startRun is now submission-only: it persists the run and returns; the
    // durable queue's worker pool executes it. It must NOT call the adapter.
    const exec = vi.spyOn(basic, 'execute').mockResolvedValue();

    const run = await startRun({ taskId: 't1', agentId: 'a1' });

    expect(createRunSpy).toHaveBeenCalledWith(expect.objectContaining({ taskId: 't1', agentId: 'a1', priority: 0 }));
    expect(exec).not.toHaveBeenCalled();
    expect(run.id).toBe('r1');
    exec.mockRestore();
  });

  it('refuses to start a run for a non-agent user', async () => {
    prismaMock.user.findUnique.mockResolvedValue({ userType: UserType.HUMAN, organizationId: 'org-1', isActive: true, agentActive: true } as never);
    await expect(startRun({ taskId: 't1', agentId: 'h1' })).rejects.toBeInstanceOf(ValidationError);
    expect(createRunSpy).not.toHaveBeenCalled();
    expect(recordDispatchRefusedSpy).toHaveBeenCalledWith('not_agent');
  });

  it('refuses to start a run for an agent disabled by policy (kill-switch)', async () => {
    prismaMock.agentPolicy.findUnique.mockResolvedValue({ enabled: false } as never);
    await expect(startRun({ taskId: 't1', agentId: 'a1' })).rejects.toBeInstanceOf(ValidationError);
    expect(createRunSpy).not.toHaveBeenCalled();
    expect(recordDispatchRefusedSpy).toHaveBeenCalledWith('agent_disabled');
  });

  it("refuses another organization's agent, as if it did not exist", async () => {
    prismaMock.user.findUnique.mockResolvedValue({ userType: UserType.AGENT, organizationId: 'org-2', isActive: true, agentActive: true } as never);
    await expect(startRun({ taskId: 't1', agentId: 'a1' })).rejects.toBeInstanceOf(NotFoundError);
    expect(createRunSpy).not.toHaveBeenCalled();
  });

  it.each([{ isActive: false, agentActive: true }, { isActive: true, agentActive: false }])('refuses a deactivated agent (%j)', async (flags) => {
    prismaMock.agentPolicy.findUnique.mockResolvedValue(null as never);
    prismaMock.user.findUnique.mockResolvedValue({ userType: UserType.AGENT, organizationId: 'org-1', ...flags } as never);
    await expect(startRun({ taskId: 't1', agentId: 'a1' })).rejects.toBeInstanceOf(ValidationError);
    expect(createRunSpy).not.toHaveBeenCalled();
  });

  it('throws NotFoundError for a missing task', async () => {
    prismaMock.task.findUnique.mockResolvedValue(null as never);
    await expect(startRun({ taskId: 'nope', agentId: 'a1' })).rejects.toBeInstanceOf(NotFoundError);
  });

  it('refuses to start a run on a task with no acceptance criteria (readiness gate = scheduler contract)', async () => {
    // Same Definition of Ready the scheduler enforces (evaluateAgentReadiness):
    // manual dispatch must not be able to run a poison task the picker skips.
    prismaMock.task.findUnique.mockResolvedValue({
      id: 't1', title: 'x', description: null, acceptanceCriteria: [],
      project: { organizationId: 'org-1' },
    } as never);
    await expect(startRun({ taskId: 't1', agentId: 'a1' })).rejects.toBeInstanceOf(ValidationError);
    expect(createRunSpy).not.toHaveBeenCalled();
    expect(recordDispatchRefusedSpy).toHaveBeenCalledWith('not_ready');
  });

  it('refuses when acceptance criteria exist but are all whitespace (fails closed, like the picker)', async () => {
    prismaMock.task.findUnique.mockResolvedValue({
      id: 't1', title: 'x', description: null, acceptanceCriteria: [{ text: '   ' }],
      project: { organizationId: 'org-1' },
    } as never);
    await expect(startRun({ taskId: 't1', agentId: 'a1' })).rejects.toBeInstanceOf(ValidationError);
    expect(createRunSpy).not.toHaveBeenCalled();
  });

  it('throws for an unknown adapter before creating a run', async () => {
    await expect(
      startRun({ taskId: 't1', agentId: 'a1', adapterId: 'bogus' }),
    ).rejects.toThrow(/unknown runtime adapter/);
    expect(createRunSpy).not.toHaveBeenCalled();
  });
});

describe('cancelRun', () => {
  it('delegates to the adapter that ran it', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({ status: 'RUNNING', adapterId: 'basic' } as never);
    const cancelSpy = vi.spyOn(basic, 'cancel').mockResolvedValue();
    await cancelRun('r1');
    expect(cancelSpy).toHaveBeenCalledWith('r1');
    cancelSpy.mockRestore();
  });

  it('is a no-op on an already-terminal run', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({ status: 'SUCCEEDED', adapterId: 'basic' } as never);
    const cancelSpy = vi.spyOn(basic, 'cancel').mockResolvedValue();
    expect(await cancelRun('r1')).toBeNull();
    expect(cancelSpy).not.toHaveBeenCalled();
    cancelSpy.mockRestore();
  });

  it('throws NotFoundError for a missing run', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue(null as never);
    await expect(cancelRun('nope')).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('pauseRun', () => {
  it('flags the loop then records PAUSED for a running, in-flight, pausable run', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({ status: 'RUNNING', adapterId: 'native' } as never);
    const pauseSpy = vi.spyOn(native, 'pause').mockResolvedValue();

    expect(await pauseRun('r1')).toBeNull();

    expect(pauseSpy).toHaveBeenCalledWith('r1');
    expect(transitionRunSpy).toHaveBeenCalledWith('r1', RunStatus.PAUSED, expect.objectContaining({ summary: expect.any(String) }));
    pauseSpy.mockRestore();
  });

  it('refuses to pause a run that is not RUNNING', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({ status: 'AWAITING_REVIEW', adapterId: 'native' } as never);
    await expect(pauseRun('r1')).rejects.toBeInstanceOf(ValidationError);
    expect(transitionRunSpy).not.toHaveBeenCalled();
  });

  it('refuses to pause when the runtime cannot suspend (basic has no pause)', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({ status: 'RUNNING', adapterId: 'basic' } as never);
    await expect(pauseRun('r1')).rejects.toBeInstanceOf(ValidationError);
    expect(transitionRunSpy).not.toHaveBeenCalled();
  });

  it('refuses to pause a run that is not executing on this server', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({ status: 'RUNNING', adapterId: 'native' } as never);
    isRunInflightSpy.mockReturnValue(false);
    await expect(pauseRun('r1')).rejects.toBeInstanceOf(ValidationError);
  });

  it('throws NotFoundError for a missing run', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue(null as never);
    await expect(pauseRun('nope')).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('resumeRun', () => {
  it('records RUNNING before unblocking the loop (so later transitions stay legal)', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({ status: 'PAUSED', adapterId: 'native' } as never);
    const order: string[] = [];
    transitionRunSpy.mockImplementation(async () => { order.push('transition'); return {}; });
    const resumeSpy = vi.spyOn(native, 'resume').mockImplementation(async () => { order.push('resume'); });

    expect(await resumeRun('r1')).toBeNull();

    expect(transitionRunSpy).toHaveBeenCalledWith('r1', RunStatus.RUNNING, expect.objectContaining({ summary: expect.any(String) }));
    expect(order).toEqual(['transition', 'resume']); // DB first, then unpark
    resumeSpy.mockRestore();
  });

  it('refuses to resume a run that is not PAUSED', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({ status: 'RUNNING', adapterId: 'native' } as never);
    await expect(resumeRun('r1')).rejects.toBeInstanceOf(ValidationError);
  });

  it('durably re-enqueues an orphaned paused run that has a stored transcript', async () => {
    // Not executing here (a restart orphaned it), but it has a checkpoint.
    prismaMock.agentRun.findUnique.mockResolvedValue({ status: 'PAUSED', adapterId: 'native' } as never);
    isRunInflightSpy.mockReturnValue(false);
    getTranscriptSpy.mockResolvedValue({ messages: [{ role: 'user', content: 'x' }] } as never);
    const resumeSpy = vi.spyOn(native, 'resume');

    expect(await resumeRun('r1')).toBeNull();

    // Re-queued (not resumed in place) and the stale lease cleared so a worker claims it.
    expect(transitionRunSpy).toHaveBeenCalledWith('r1', RunStatus.QUEUED, expect.objectContaining({ summary: expect.any(String) }));
    expect(prismaMock.agentRun.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'r1' },
      data: { claimedBy: null, claimedAt: null, leaseExpiresAt: null, attempts: 0 },
    }));
    expect(resumeSpy).not.toHaveBeenCalled(); // no in-memory resume
    resumeSpy.mockRestore();
  });

  it('refuses an orphaned paused run with no transcript to rehydrate from', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({ status: 'PAUSED', adapterId: 'native' } as never);
    isRunInflightSpy.mockReturnValue(false);
    getTranscriptSpy.mockResolvedValue(null as never);
    await expect(resumeRun('r1')).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('answerClarification', () => {
  const pendingOnAwaitingInput = {
    status: 'PENDING',
    runId: 'r1',
    run: { status: 'AWAITING_INPUT', adapterId: 'native' },
  };

  it('wakes the parked loop then persists the answer', async () => {
    prismaMock.runClarificationRequest.findUnique.mockResolvedValue(pendingOnAwaitingInput as never);
    const answerSpy = vi.spyOn(native, 'answerClarification').mockResolvedValue(true);

    await answerClarification({ clarificationId: 'c1', answer: 'Postgres', userId: 'u1' });

    expect(answerSpy).toHaveBeenCalledWith('r1', 'Postgres');
    expect(recordAnswerSpy).toHaveBeenCalledWith({ clarificationId: 'c1', answer: 'Postgres', userId: 'u1' });
    answerSpy.mockRestore();
  });

  it('rejects (and does not persist) when no live loop is waiting', async () => {
    prismaMock.runClarificationRequest.findUnique.mockResolvedValue(pendingOnAwaitingInput as never);
    const answerSpy = vi.spyOn(native, 'answerClarification').mockResolvedValue(false);
    await expect(answerClarification({ clarificationId: 'c1', answer: 'x', userId: 'u1' }))
      .rejects.toBeInstanceOf(ValidationError);
    expect(recordAnswerSpy).not.toHaveBeenCalled();
    answerSpy.mockRestore();
  });

  it('durably resumes an orphaned clarification: folds the answer into the transcript + re-enqueues', async () => {
    prismaMock.runClarificationRequest.findUnique.mockResolvedValue(pendingOnAwaitingInput as never);
    isRunInflightSpy.mockReturnValue(false); // orphaned by a restart
    appendClarificationAnswerSpy.mockResolvedValue(true);
    const answerSpy = vi.spyOn(native, 'answerClarification');

    await answerClarification({ clarificationId: 'c1', answer: 'Postgres', userId: 'u1' });

    expect(appendClarificationAnswerSpy).toHaveBeenCalledWith('r1', 'Postgres'); // answer folded in
    expect(recordAnswerSpy).toHaveBeenCalled(); // marked ANSWERED
    expect(transitionRunSpy).toHaveBeenCalledWith('r1', RunStatus.QUEUED, expect.objectContaining({ summary: expect.any(String) }));
    expect(prismaMock.agentRun.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { claimedBy: null, claimedAt: null, leaseExpiresAt: null, attempts: 0 },
    }));
    expect(answerSpy).not.toHaveBeenCalled(); // no in-memory wake
    answerSpy.mockRestore();
  });

  it('refuses a durable answer when the stored transcript is not a clarification park', async () => {
    prismaMock.runClarificationRequest.findUnique.mockResolvedValue(pendingOnAwaitingInput as never);
    isRunInflightSpy.mockReturnValue(false);
    appendClarificationAnswerSpy.mockResolvedValue(false); // not an ask_human park
    await expect(answerClarification({ clarificationId: 'c1', answer: 'x', userId: 'u1' }))
      .rejects.toBeInstanceOf(ValidationError);
    expect(recordAnswerSpy).not.toHaveBeenCalled();
  });

  it('rejects a clarification that is not PENDING', async () => {
    prismaMock.runClarificationRequest.findUnique.mockResolvedValue({ ...pendingOnAwaitingInput, status: 'ANSWERED' } as never);
    await expect(answerClarification({ clarificationId: 'c1', answer: 'x', userId: 'u1' }))
      .rejects.toBeInstanceOf(ValidationError);
  });

  it('rejects when the run is not AWAITING_INPUT', async () => {
    prismaMock.runClarificationRequest.findUnique.mockResolvedValue({
      ...pendingOnAwaitingInput, run: { status: 'RUNNING', adapterId: 'native' },
    } as never);
    await expect(answerClarification({ clarificationId: 'c1', answer: 'x', userId: 'u1' }))
      .rejects.toBeInstanceOf(ValidationError);
  });

  // (An orphaned run no longer executing here now takes the durable-resume path —
  // covered by the two "durably resumes …" / "refuses …" cases above.)

  it('throws NotFoundError for a missing clarification', async () => {
    prismaMock.runClarificationRequest.findUnique.mockResolvedValue(null as never);
    await expect(answerClarification({ clarificationId: 'nope', answer: 'x', userId: 'u1' }))
      .rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('decideApproval', () => {
  const pendingOnAwaitingInput = {
    status: 'PENDING',
    runId: 'r1',
    action: 'open_pr',
    run: { status: 'AWAITING_INPUT', adapterId: 'native' },
  };
  // A transcript parked on exactly one gated call (open_pr) — the resumable shape.
  const parkOn = (calls: { id: string; name: string; arguments: string }[]) => ({
    messages: [
      { role: 'user', content: 'ship it' },
      { role: 'assistant', content: 'Opening the PR.', toolCalls: calls },
    ],
  });

  it('wakes the parked loop then persists the decision', async () => {
    prismaMock.runApprovalRequest.findUnique.mockResolvedValue(pendingOnAwaitingInput as never);
    const resolveSpy = vi.spyOn(native, 'resolveApproval').mockResolvedValue(true);

    await decideApproval({ approvalId: 'a1', approved: true, userId: 'u1' });

    expect(resolveSpy).toHaveBeenCalledWith('r1', { approved: true, reason: undefined });
    expect(recordDecisionSpy).toHaveBeenCalledWith({ approvalId: 'a1', approved: true, userId: 'u1' });
    resolveSpy.mockRestore();
  });

  it('durably re-enqueues an orphaned single-action approval park', async () => {
    prismaMock.runApprovalRequest.findUnique.mockResolvedValue(pendingOnAwaitingInput as never);
    isRunInflightSpy.mockReturnValue(false); // orphaned by a restart
    getTranscriptSpy.mockResolvedValue(parkOn([{ id: 'g1', name: 'open_pr', arguments: '{}' }]) as never);
    const resolveSpy = vi.spyOn(native, 'resolveApproval');

    await decideApproval({ approvalId: 'a1', approved: true, userId: 'u1' });

    expect(recordDecisionSpy).toHaveBeenCalled();
    expect(transitionRunSpy).toHaveBeenCalledWith('r1', RunStatus.QUEUED, expect.objectContaining({ summary: expect.stringMatching(/approved/i) }));
    expect(prismaMock.agentRun.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { claimedBy: null, claimedAt: null, leaseExpiresAt: null, attempts: 0 },
    }));
    expect(resolveSpy).not.toHaveBeenCalled(); // no in-memory wake
    resolveSpy.mockRestore();
  });

  it('refuses a durable decision when the park had multiple tool calls (unsafe to re-drive)', async () => {
    prismaMock.runApprovalRequest.findUnique.mockResolvedValue(pendingOnAwaitingInput as never);
    isRunInflightSpy.mockReturnValue(false);
    getTranscriptSpy.mockResolvedValue(parkOn([
      { id: 'w1', name: 'write_file', arguments: '{}' },
      { id: 'g1', name: 'open_pr', arguments: '{}' },
    ]) as never);
    await expect(decideApproval({ approvalId: 'a1', approved: true, userId: 'u1' }))
      .rejects.toBeInstanceOf(ValidationError);
    expect(recordDecisionSpy).not.toHaveBeenCalled();
  });

  it('rejects (and does not persist) when no live loop is waiting', async () => {
    prismaMock.runApprovalRequest.findUnique.mockResolvedValue(pendingOnAwaitingInput as never);
    const resolveSpy = vi.spyOn(native, 'resolveApproval').mockResolvedValue(false);
    await expect(decideApproval({ approvalId: 'a1', approved: false, userId: 'u1' }))
      .rejects.toBeInstanceOf(ValidationError);
    expect(recordDecisionSpy).not.toHaveBeenCalled();
    resolveSpy.mockRestore();
  });

  it('rejects an approval that is not PENDING', async () => {
    prismaMock.runApprovalRequest.findUnique.mockResolvedValue({ ...pendingOnAwaitingInput, status: 'APPROVED' } as never);
    await expect(decideApproval({ approvalId: 'a1', approved: true, userId: 'u1' }))
      .rejects.toBeInstanceOf(ValidationError);
  });

  it('rejects when the run is not AWAITING_INPUT', async () => {
    prismaMock.runApprovalRequest.findUnique.mockResolvedValue({
      ...pendingOnAwaitingInput, run: { status: 'RUNNING', adapterId: 'native' },
    } as never);
    await expect(decideApproval({ approvalId: 'a1', approved: true, userId: 'u1' }))
      .rejects.toBeInstanceOf(ValidationError);
  });

  it('throws NotFoundError for a missing approval', async () => {
    prismaMock.runApprovalRequest.findUnique.mockResolvedValue(null as never);
    await expect(decideApproval({ approvalId: 'nope', approved: true, userId: 'u1' }))
      .rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('stopAgentRuns (kill switch)', () => {
  it('cancels every live run, and one failure does not shield the rest', async () => {
    prismaMock.agentRun.findMany.mockResolvedValue([{ id: 'stuck' }, { id: 'r2' }] as never);
    prismaMock.agentRun.findUnique.mockResolvedValue({ status: RunStatus.RUNNING, adapterId: 'native' } as never);
    const cancel = vi.spyOn(native, 'cancel').mockRejectedValueOnce(new Error('boom')).mockResolvedValue();
    expect(await stopAgentRuns('a1')).toBe(1);
    expect(cancel.mock.calls.map((c) => c[0])).toEqual(['stuck', 'r2']);
    cancel.mockRestore();
  });
});

describe('resolveRunnerAgentId', () => {
  it('prefers the task assignee when it is an active agent', async () => {
    prismaMock.task.findUnique.mockResolvedValue({
      assignee: { id: 'agent-assignee', userType: UserType.AGENT, agentActive: true },
      project: { organizationId: 'org-1' },
    } as never);
    expect(await resolveRunnerAgentId('t1')).toBe('agent-assignee');
  });

  it('falls back to the first active agent when the assignee is a human', async () => {
    prismaMock.task.findUnique.mockResolvedValue({
      assignee: { id: 'human', userType: UserType.HUMAN, agentActive: false },
      project: { organizationId: 'org-1' },
    } as never);
    prismaMock.user.findFirst.mockResolvedValue({ id: 'pool-agent' } as never);
    expect(await resolveRunnerAgentId('t1')).toBe('pool-agent');
    // Only this organization's agents: another tenant's must never be borrowed.
    expect(prismaMock.user.findFirst.mock.calls.at(-1)?.[0]?.where).toMatchObject({ organizationId: 'org-1' });
  });

  it('returns null when the deployment has no agents', async () => {
    prismaMock.task.findUnique.mockResolvedValue({ assignee: null, project: { organizationId: 'org-1' } } as never);
    prismaMock.user.findFirst.mockResolvedValue(null as never);
    expect(await resolveRunnerAgentId('t1')).toBeNull();
  });
});

// ── crash-window self-healing + live-lease fencing (functional audit) ────────

describe('durable-path hardening', () => {
  it('answerClarification self-heals: ANSWERED row + run still AWAITING_INPUT → re-enqueues instead of dead-ending', async () => {
    prismaMock.runClarificationRequest.findUnique.mockResolvedValue({
      status: 'ANSWERED',
      runId: 'r1',
      run: { status: 'AWAITING_INPUT', adapterId: 'native' },
    } as never);
    isRunInflightSpy.mockReturnValue(false);
    prismaMock.agentRun.findUnique.mockResolvedValue({ claimedBy: null, leaseExpiresAt: null } as never);

    await answerClarification({ clarificationId: 'c1', answer: 'retry', userId: 'u1' });

    expect(transitionRunSpy).toHaveBeenCalledWith('r1', RunStatus.QUEUED, expect.anything());
    expect(recordAnswerSpy).not.toHaveBeenCalled(); // already recorded by the crashed attempt
  });

  it('decideApproval self-heals: APPROVED row + run still AWAITING_INPUT → re-enqueues instead of dead-ending', async () => {
    prismaMock.runApprovalRequest.findUnique.mockResolvedValue({
      status: 'APPROVED',
      runId: 'r1',
      action: 'open_pr',
      requestedAt: new Date(),
      run: { status: 'AWAITING_INPUT', adapterId: 'native' },
    } as never);
    isRunInflightSpy.mockReturnValue(false);
    prismaMock.agentRun.findUnique.mockResolvedValue({ claimedBy: null, leaseExpiresAt: null } as never);

    await decideApproval({ approvalId: 'a1', approved: true, userId: 'u1' });

    expect(transitionRunSpy).toHaveBeenCalledWith('r1', RunStatus.QUEUED, expect.anything());
    expect(recordDecisionSpy).not.toHaveBeenCalled();
  });

  it('refuses the durable path while another server holds a CURRENT lease (no double execution)', async () => {
    prismaMock.runClarificationRequest.findUnique.mockResolvedValue({
      status: 'PENDING',
      runId: 'r1',
      askedAt: new Date(),
      run: { status: 'AWAITING_INPUT', adapterId: 'native' },
    } as never);
    isRunInflightSpy.mockReturnValue(false); // not live HERE...
    prismaMock.agentRun.findUnique.mockResolvedValue({
      claimedBy: 'worker-on-replica-b',
      leaseExpiresAt: new Date(Date.now() + 60_000), // ...but live THERE
    } as never);

    await expect(answerClarification({ clarificationId: 'c1', answer: 'x', userId: 'u1' }))
      .rejects.toBeInstanceOf(ConflictError);
    expect(transitionRunSpy).not.toHaveBeenCalled();
  });
});

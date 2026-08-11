/**
 * Phase 2.6 — model checking the lifecycle as ENFORCED, not as declared.
 *
 * `runLifecycle.model.test.ts` proves the transition table is well-formed. That
 * is necessary and not sufficient: a perfect table means nothing if a service
 * writes `status` around it, or if the guard is read-then-write and two callers
 * both pass it.
 *
 * So this drives a real run into each of the nine states and attempts all nine
 * transitions from each — 81 pairs against real Postgres — asserting the
 * outcome matches the table exactly. Then it searches the control-plane
 * operations for any sequence that resurrects a finished run, which is the one
 * failure the programme calls out by name.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { RunStatus } from '@prisma/client';
import { getTestPrisma, prepareSchema, resetDb, disconnectTestPrisma, ensureTestOrg } from './harness';
import { transitionRun } from '../../services/agentRun.service';
import { canTransition, isTerminal } from '../../lib/runLifecycle';
import { cancelRun, pauseRun, resumeRun } from '../../modules/agent-runtime/runOrchestrator';

const prisma = getTestPrisma();
const ALL = Object.values(RunStatus) as RunStatus[];

beforeAll(async () => {
  await prepareSchema();
});
beforeEach(async () => {
  await resetDb();
});
afterAll(async () => {
  await disconnectTestPrisma();
});

let seq = 0;

async function freshRun(): Promise<string> {
  const orgId = await ensureTestOrg();
  const agent = await prisma.user.create({
    data: { email: `lc-${++seq}@model.test`, name: 'Agent', passwordHash: 'x', role: 'ENGINEER', organizationId: orgId },
  });
  const project = await prisma.project.create({
    data: { organizationId: orgId, name: 'LC', slug: `lc-${++seq}`, category: 'PLATFORM', phase: 'DEVELOPMENT' },
  });
  const task = await prisma.task.create({
    data: { title: `lc ${++seq}`, projectId: project.id, status: 'TODO', priority: 'P2', creatorId: agent.id, taskNumber: ++seq },
  });
  const run = await prisma.agentRun.create({
    data: { taskId: task.id, agentId: agent.id, organizationId: orgId, projectId: project.id, status: RunStatus.QUEUED },
  });
  return run.id;
}

/**
 * Shortest legal path from QUEUED into each state — every step a real
 * `transitionRun`, so a run reaches its state the way production does rather
 * than by writing the column.
 */
const PATH_TO: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  [RunStatus.QUEUED]: [],
  [RunStatus.RUNNING]: [RunStatus.RUNNING],
  [RunStatus.PAUSED]: [RunStatus.RUNNING, RunStatus.PAUSED],
  [RunStatus.AWAITING_REVIEW]: [RunStatus.RUNNING, RunStatus.AWAITING_REVIEW],
  [RunStatus.AWAITING_INPUT]: [RunStatus.RUNNING, RunStatus.AWAITING_INPUT],
  [RunStatus.BLOCKED]: [RunStatus.RUNNING, RunStatus.BLOCKED],
  [RunStatus.SUCCEEDED]: [RunStatus.RUNNING, RunStatus.SUCCEEDED],
  [RunStatus.FAILED]: [RunStatus.FAILED],
  [RunStatus.CANCELLED]: [RunStatus.CANCELLED],
};

async function runInState(state: RunStatus): Promise<string> {
  const runId = await freshRun();
  for (const step of PATH_TO[state]) await transitionRun(runId, step);
  const row = await prisma.agentRun.findUniqueOrThrow({ where: { id: runId }, select: { status: true } });
  expect(row.status, `failed to place a run in ${state}`).toBe(state);
  return runId;
}

async function statusOf(runId: string): Promise<RunStatus> {
  return (await prisma.agentRun.findUniqueOrThrow({ where: { id: runId }, select: { status: true } })).status;
}

// ─── The exhaustive sweep ────────────────────────────────────────────────────

describe('enforcement matches the model, for every state', () => {
  for (const from of ALL) {
    it(`from ${from}: accepts exactly the legal transitions and refuses the rest`, async () => {
      for (const to of ALL) {
        const runId = await runInState(from);
        const legal = canTransition(from, to);

        if (legal) {
          await expect(transitionRun(runId, to), `${from} → ${to} should be allowed`).resolves.toBeDefined();
          expect(await statusOf(runId)).toBe(to);
        } else {
          await expect(transitionRun(runId, to), `${from} → ${to} should be refused`).rejects.toThrow(/illegal run transition/);
          // A refusal must also be a no-op: throwing after writing would be
          // worse than not throwing at all.
          expect(await statusOf(runId), `${from} → ${to} was refused but still wrote`).toBe(from);
        }
      }
    });
  }
});

// ─── The named failure: resurrecting a finished run ──────────────────────────

describe('a terminal run cannot be resurrected, by any route', () => {
  const TERMINAL = ALL.filter(isTerminal);

  it('no transition escapes a terminal state, and none of them writes', async () => {
    for (const from of TERMINAL) {
      for (const to of ALL) {
        const runId = await runInState(from);
        await expect(transitionRun(runId, to), `${from} → ${to}`).rejects.toThrow(/illegal run transition/);
        expect(await statusOf(runId)).toBe(from);
      }
    }
  });

  it('the control plane refuses to reopen a finished run', async () => {
    for (const from of TERMINAL) {
      const runId = await runInState(from);

      // cancel is idempotent-by-design on a finished run: it returns without
      // acting rather than throwing, so a double-click cannot corrupt state.
      await expect(cancelRun(runId)).resolves.toBeNull();
      expect(await statusOf(runId)).toBe(from);

      // pause and resume are refusals — a finished run has nothing to suspend.
      await expect(pauseRun(runId)).rejects.toThrow();
      expect(await statusOf(runId)).toBe(from);
      await expect(resumeRun(runId)).rejects.toThrow();
      expect(await statusOf(runId)).toBe(from);
    }
  });

  // Length-2 search over the control operations. The single-step guards are
  // easy to get right; a sequence that walks a run out of a terminal state via
  // an intermediate step is the failure worth searching for.
  it('no two-operation sequence moves a finished run', async () => {
    const OPS: Array<[string, (id: string) => Promise<unknown>]> = [
      ['cancel', cancelRun],
      ['pause', pauseRun],
      ['resume', resumeRun],
    ];
    for (const from of TERMINAL) {
      for (const [nameA, opA] of OPS) {
        for (const [nameB, opB] of OPS) {
          const runId = await runInState(from);
          await opA(runId).catch(() => undefined);
          await opB(runId).catch(() => undefined);
          expect(await statusOf(runId), `${from} survived ${nameA} → ${nameB}`).toBe(from);
        }
      }
    }
  });
});

// ─── Concurrency: the guard is compare-and-swap, not read-then-write ─────────

describe('two simultaneous transitions cannot both win', () => {
  it('refuses the loser rather than letting the last write land', async () => {
    const runId = await runInState(RunStatus.RUNNING);

    // Both are individually legal from RUNNING. A read-assert-update guard lets
    // both pass the assert, and whichever writes last wins — a cancel could
    // overwrite SUCCEEDED after the fact, which is a false audit record.
    const results = await Promise.allSettled([
      transitionRun(runId, RunStatus.SUCCEEDED),
      transitionRun(runId, RunStatus.CANCELLED),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const final = await statusOf(runId);
    expect([RunStatus.SUCCEEDED, RunStatus.CANCELLED]).toContain(final);
    // …and the survivor is terminal, so nothing further can move it.
    expect(isTerminal(final)).toBe(true);
  });

  it('a burst of conflicting transitions still yields exactly one winner', async () => {
    const runId = await runInState(RunStatus.RUNNING);
    const targets = [RunStatus.SUCCEEDED, RunStatus.FAILED, RunStatus.CANCELLED, RunStatus.PAUSED, RunStatus.BLOCKED, RunStatus.AWAITING_REVIEW];
    const results = await Promise.allSettled(targets.map((t) => transitionRun(runId, t)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });
});

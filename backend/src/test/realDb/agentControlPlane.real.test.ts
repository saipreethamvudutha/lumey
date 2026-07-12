/**
 * Agent control-plane safety — end to end against a real Postgres. The audit
 * P0/P1 fixes are unit-tested with prismaMock; these prove the same guarantees
 * hold through real transactions + real queries (the class of bug a mock can't
 * catch: a column default, a transaction boundary, a query filter):
 *
 *   1. Client-visibility — an agent-filed follow-up is `clientVisible: false`
 *      even off a client-visible parent, and a client-board query (the
 *      `clientVisible: true` filter) never returns it.
 *   2. Durable create_task quota — the per-run count persists on the run row and
 *      a fresh read (what a resumed process does) sees it, so the cap survives a
 *      restart.
 *   3. Agent-filed triage — the follow-up carries the `agent-filed` label + a
 *      SPAWNED_FROM link, so the operator "Agent proposals" query surfaces it.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { getTestPrisma, prepareSchema, resetDb, disconnectTestPrisma, ensureTestOrg } from './harness';
import { spawnSubtask } from '../../services/taskLink.service';
import { getAgentTasksFiled, incrementAgentTasksFiled } from '../../services/agentRun.service';

const prisma = getTestPrisma();

beforeAll(async () => { await prepareSchema(); });
beforeEach(async () => { await resetDb(); });
afterAll(async () => { await disconnectTestPrisma(); });

let seq = 0;

async function boot() {
  const orgId = await ensureTestOrg();
  const agent = await prisma.user.create({
    data: { email: `acp-agent-${seq++}@lumey.in`, name: 'Codey', passwordHash: 'x', role: 'ENGINEER', organizationId: orgId, userType: 'AGENT' },
  });
  const project = await prisma.project.create({
    data: { organizationId: orgId, name: 'P', slug: `acp-${seq++}`, category: 'PLATFORM', phase: 'DEVELOPMENT' },
  });
  return { orgId, agentId: agent.id, projectId: project.id };
}

async function clientVisibleParent(ctx: { agentId: string; projectId: string }) {
  return prisma.task.create({
    data: {
      title: 'Client-facing parent', projectId: ctx.projectId, status: 'IN_PROGRESS',
      priority: 'P1', creatorId: ctx.agentId, taskNumber: ++seq, clientVisible: true,
    },
  });
}

describe('agent-filed follow-ups are internal (client-board safety)', () => {
  it('files clientVisible:false even off a client-visible parent, and the client-board query excludes it', async () => {
    const ctx = await boot();
    const parent = await clientVisibleParent(ctx);

    // The exact call the agent create_task tool makes.
    const child = await spawnSubtask(
      parent.id,
      { title: 'Latent bug the agent noticed', labels: ['agent-filed'], clientVisible: false },
      ctx.agentId,
    );

    // Persisted internal, despite the parent being client-visible.
    const row = await prisma.task.findUnique({ where: { id: child.id }, select: { clientVisible: true, labels: true } });
    expect(row?.clientVisible).toBe(false);

    // A client-board-style query (clientVisible: true) must not return it.
    const clientBoard = await prisma.task.findMany({
      where: { projectId: ctx.projectId, clientVisible: true },
      select: { id: true },
    });
    expect(clientBoard.map((t) => t.id)).not.toContain(child.id);
    // The parent (genuinely client-visible) still shows.
    expect(clientBoard.map((t) => t.id)).toContain(parent.id);
  });

  it('a human "spin off subtask" (no override) still INHERITS the parent visibility', async () => {
    const ctx = await boot();
    const parent = await clientVisibleParent(ctx);
    const child = await spawnSubtask(parent.id, { title: 'Human spin-off' }, ctx.agentId);
    const row = await prisma.task.findUnique({ where: { id: child.id }, select: { clientVisible: true } });
    expect(row?.clientVisible).toBe(true);
  });
});

describe('durable create_task quota survives resume', () => {
  it('persists the per-run count on the run row; a fresh read sees it', async () => {
    const ctx = await boot();
    const task = await prisma.task.create({
      data: { title: 'T', projectId: ctx.projectId, status: 'TODO', priority: 'P2', creatorId: ctx.agentId, taskNumber: ++seq },
    });
    const run = await prisma.agentRun.create({
      data: { taskId: task.id, agentId: ctx.agentId, organizationId: ctx.orgId, projectId: ctx.projectId },
    });

    expect(await getAgentTasksFiled(run.id)).toBe(0);
    await incrementAgentTasksFiled(run.id);
    await incrementAgentTasksFiled(run.id);

    // A resumed process reseeds from this read — it must reflect prior filings.
    expect(await getAgentTasksFiled(run.id)).toBe(2);
    const row = await prisma.agentRun.findUnique({ where: { id: run.id }, select: { agentTasksFiled: true } });
    expect(row?.agentTasksFiled).toBe(2);
  });
});

describe('agent-filed triage — provenance the operator view queries', () => {
  it('stamps the agent-filed label + a SPAWNED_FROM link; the label query finds it', async () => {
    const ctx = await boot();
    const parent = await clientVisibleParent(ctx);
    const child = await spawnSubtask(
      parent.id,
      { title: 'Follow-up', labels: ['agent-filed'], clientVisible: false },
      ctx.agentId,
    );

    // Creator is the agent (activity shows the agent 🤖).
    const row = await prisma.task.findUnique({ where: { id: child.id }, select: { labels: true, creatorId: true, status: true } });
    expect(row?.labels).toContain('agent-filed');
    expect(row?.creatorId).toBe(ctx.agentId);
    expect(row?.status).toBe('BACKLOG');

    // SPAWNED_FROM link back to the parent (provenance).
    const link = await prisma.taskLink.findFirst({ where: { fromTaskId: child.id, toTaskId: parent.id, type: 'SPAWNED_FROM' } });
    expect(link).not.toBeNull();

    // The operator "Agent proposals" query (by label) surfaces exactly it.
    const proposals = await prisma.task.findMany({
      where: { projectId: ctx.projectId, labels: { has: 'agent-filed' } },
      select: { id: true },
    });
    expect(proposals.map((t) => t.id)).toEqual([child.id]);
  });
});

/**
 * Agent-runtime capability module (M2). Owns the run model + lifecycle and,
 * for now, exposes read-only run visibility under tasks. The write side — a
 * RuntimeAdapter driving real executions — lands in M2.2; the run service it
 * will call already exists (`services/agentRun.service`).
 */
import { RunStatus } from '@prisma/client';
import runRoutes from './agentRun.routes';
import inboxRoutes from './inbox.routes';
import modelRoutes from './models.routes';
import fleetRoutes from './fleet.routes';
import gatewayRoutes from './gateway.routes';
import type { RunTransitionedEvent } from './events';
import prisma from '../../config/database';
import { isTerminal } from '../../lib/runLifecycle';
import { issueRunReceipt } from '../../services/runReceipt.service';
import { advanceTaskForRun } from '../../services/task.service';
import type { ModuleManifest } from '../../kernel';

export const agentRuntimeModule: ModuleManifest = {
  id: 'agent-runtime',
  version: '1.0.0',
  entitlement: 'agent-runtime',
  routes: [
    { path: '/api/v1', router: runRoutes },
    { path: '/api/v1', router: inboxRoutes },
    { path: '/api/v1', router: modelRoutes },
    { path: '/api/v1', router: fleetRoutes },
    { path: '/api/v1', router: gatewayRoutes },
  ],
  init: (ctx) => {
    // Governance: issue/refresh the run receipt whenever a run comes to rest —
    // a terminal state, or AWAITING_REVIEW (the common "agent finished, over to a
    // human" point). Idempotent upsert, so a resume-then-rest just refreshes it.
    ctx.bus.subscribe<RunTransitionedEvent>('run.transitioned', async (event) => {
      if (isTerminal(event.to) || event.to === RunStatus.AWAITING_REVIEW) {
        await issueRunReceipt(event.runId);
      }
      // Human↔agent claim lock: move the task's board column to follow its run
      // (RUNNING → In Progress, AWAITING_REVIEW → In Review) so a human never
      // silently grabs a task an agent is already working. Best-effort.
      // A mission moves its own task: one finished step is not a finished task.
      const run = await prisma.agentRun.findUnique({ where: { id: event.runId }, select: { missionStepId: true } });
      if (!run?.missionStepId) await advanceTaskForRun(event.taskId, event.to).catch(() => undefined);
    });
  },
};

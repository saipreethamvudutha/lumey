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
import { logger } from '../../lib/logger';
import { isTerminal } from '../../lib/runLifecycle';
import { issueRunReceipt } from '../../services/runReceipt.service';
import { followWork } from '../../services/cardMoves';
import { tellOverseer, type AgentNews } from '../../services/overseer.service';
import type { ModuleManifest } from '../../kernel';

/** What the person who oversees the agent should hear about. A mission reports as a whole, except when it needs an answer. */
function newsOf(run: { missionStepId: string | null; agentId: string; requestedById: string | null; error: string | null; summary: string | null; projectId: string | null; agent: { name: string }; task: { title: string }; missionStep: { missionId: string } | null }, event: RunTransitionedEvent): AgentNews | null {
  if (!run.projectId) return null;
  const base = { agentId: run.agentId, projectId: run.projectId, alsoTell: run.requestedById, runId: event.runId, link: run.missionStep ? `/missions/${run.missionStep.missionId}` : `/projects/${run.projectId}/tasks/${event.taskId}` };
  if (event.to === RunStatus.AWAITING_INPUT) return { ...base, type: 'agent_needs_you', title: `${run.agent.name} needs you: ${run.task.title}`, body: run.summary ?? undefined };
  if (run.missionStepId) return null;
  if (event.to === RunStatus.FAILED) return { ...base, type: 'agent_run_failed', title: `${run.agent.name} could not finish: ${run.task.title}`, body: run.error ?? undefined };
  if (event.to === RunStatus.AWAITING_REVIEW) return { ...base, type: 'agent_work_ready', title: `${run.agent.name} finished: ${run.task.title}`, body: 'Ready for you to review.' };
  return null;
}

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
      const run = await prisma.agentRun.findUnique({ where: { id: event.runId }, select: { missionStepId: true, agentId: true, requestedById: true, error: true, summary: true, projectId: true, agent: { select: { name: true } }, task: { select: { title: true } }, missionStep: { select: { missionId: true } } } });
      if (run && !run.missionStepId) {
        await followWork({ taskId: event.taskId, runTo: event.to, agentId: run.agentId, runId: event.runId })
          .catch((err) => logger.warn({ err, runId: event.runId }, '[card-moves] the card could not follow its run'));
      }
      const news = run && newsOf(run, event);
      if (news) await tellOverseer(news).catch((err) => logger.warn({ err, runId: event.runId }, '[agent-runtime] could not notify the overseer'));
    });
  },
};

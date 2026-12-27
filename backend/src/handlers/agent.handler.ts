import type { Request, Response, NextFunction } from 'express';
import * as service from '../services/agent.service';
import { getKnowledgePackForAgent } from '../services/agentKnowledgePack.service';
import { getNextTaskForAgent } from '../services/agentNextTask.service';
import { assertAgentInOrg, resolveEffectivePolicy, upsertAgentPolicy, listAgentPolicyVersions } from '../services/agentPolicy.service';
import { stopAgentRuns } from '../modules/agent-runtime/runOrchestrator';
import { logActivity } from '../services/activity.service';

// GET /api/v1/agents/:id/policy — the agent's effective governance policy
// (kill-switch, tool allowlist, per-run ceilings, model). Always fully defaulted.
export async function getAgentPolicyHandler(req: Request, res: Response, next: NextFunction) {
  try {
    await assertAgentInOrg(req.params.id, req.user!.organizationId);
    const policy = await resolveEffectivePolicy(req.params.id);
    res.json({ success: true, data: policy });
  } catch (err) {
    next(err);
  }
}

// PUT /api/v1/agents/:id/policy — set the agent's policy (admin). Body accepts any
// of: enabled, allowedTools (string[]|null), maxRunTokens, maxRunSteps, model.
// Every write is versioned (AgentPolicyVersion, attributed to the caller) and
// mirrored to the activity feed.
export async function updateAgentPolicyHandler(req: Request, res: Response, next: NextFunction) {
  try {
    await assertAgentInOrg(req.params.id, req.user!.organizationId);
    const policy = await upsertAgentPolicy(req.params.id, req.body ?? {}, req.user!.id);
    // The kill switch means now, not "after the current runs finish".
    if (!policy.enabled) await stopAgentRuns(req.params.id);
    await logActivity({
      userId: req.user!.id,
      action: 'updated_agent_policy',
      targetType: 'user',
      targetId: req.params.id,
      details: { changes: Object.keys(req.body ?? {}) },
    });
    res.json({ success: true, data: policy });
  } catch (err) {
    next(err);
  }
}

// GET /api/v1/agents/:id/policy/versions — the policy's immutable change
// history, newest first ([] when the agent has never had a policy).
export async function getAgentPolicyVersionsHandler(req: Request, res: Response, next: NextFunction) {
  try {
    await assertAgentInOrg(req.params.id, req.user!.organizationId);
    const versions = await listAgentPolicyVersions(req.params.id);
    res.json({ success: true, data: versions });
  } catch (err) {
    next(err);
  }
}

// POST /api/v1/agents/me/budget-increment
// Body: { usdCents: number }
// Auth: any authenticated agent user (rejected for humans inside the service).
export async function budgetIncrementHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const usdCents = Number(req.body?.usdCents);
    const result = await service.incrementAgentBudget(req.user!.id, usdCents);
    res.status(200).json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
}

// GET /api/v1/agents/me/knowledge-pack/:projectSlug
// Returns a single bundle of project context (project info, members, recent
// activity, active-sprint tasks, decisions, the agent's own assigned tasks,
// quick stats) so the runtime can fetch one response per task. Auth is
// agent-only + project-membership; both are enforced inside the service.
export async function knowledgePackHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await getKnowledgePackForAgent(
      req.user!.id,
      req.user!.userType,
      req.params.projectSlug,
    );
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

// GET /api/v1/agents/me/next-task
// Returns ONE task — the highest-priority, unblocked, ready-to-work task
// assigned to the calling agent. Returns { data: null } when nothing is
// ready (runtime should idle / poll later). Auth is agent-only;
// enforced in the service so the error message is human-readable.
export async function nextTaskHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await getNextTaskForAgent(req.user!.id, req.user!.userType);
    res.status(200).json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
}

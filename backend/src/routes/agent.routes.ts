import { Router } from 'express';
import { authenticate } from '../middleware/authenticate';
import { authorize } from '../middleware/authorize';
import { requireHuman } from '../middleware/requireHuman';
import { requireRoles } from '../middleware/requireRoles';
import { validate } from '../middleware/validate';
import { agentPolicySchema } from '../validators/agentPolicy.schema';
import * as handler from '../handlers/agent.handler';

const router = Router();

// All agent-self endpoints require auth; the service layer asserts the
// caller is actually an agent (req.user.userType === 'AGENT'). We don't
// gate at the route layer because we want a clear error message ("Budget
// increment is an agent-only action") rather than a generic 403.

router.post('/agents/me/budget-increment', authenticate, handler.budgetIncrementHandler);

// Per-task knowledge-pack bundle. Agent-only (enforced in the service) and
// requires project membership.
router.get('/agents/me/knowledge-pack/:projectSlug', authenticate, handler.knowledgePackHandler);

// 2026-05-23 Layer 2 / agent control plane.
// Next-task picker. The runtime calls this once per work cycle to get
// the single highest-priority, unblocked, assigned task. Agent-only;
// see agentNextTask.service for the full selection contract.
router.get('/agents/me/next-task', authenticate, handler.nextTaskHandler);

// Governance policy for a specific agent. Read needs user.view; write (admin)
// is for super admins only, like every other way to change what an agent may do.
router.get('/agents/:id/policy', authenticate, authorize('user.view'), handler.getAgentPolicyHandler);
router.put('/agents/:id/policy', authenticate, requireRoles('SUPER_ADMIN'), validate(agentPolicySchema), requireHuman, handler.updateAgentPolicyHandler);
// Change history (PR4): reading who-changed-what is a governance read — same
// gate as reading the policy itself.
router.get('/agents/:id/policy/versions', authenticate, authorize('user.view'), handler.getAgentPolicyVersionsHandler);

export default router;

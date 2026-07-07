import { Router } from 'express';
import { authenticate } from '../middleware/authenticate';
import { requireRoles } from '../middleware/requireRoles';
import { validate } from '../middleware/validate';
import { createSkillSchema, updateSkillSchema } from '../validators/agentSkill.schema';
import * as handler from '../handlers/agentSkill.handler';

const router = Router();

// Agent skill packs (the "crew") — org-scoped, tenant from the session. Reads are
// open to any authenticated member (the task skill picker + card badges need the
// list); create/update/delete are SUPER_ADMIN (defining crew behaviour is an
// operator action, same posture as agent policies).
router.get('/', authenticate, handler.listSkillsHandler);
router.get('/:id', authenticate, handler.getSkillHandler);
router.post('/', authenticate, requireRoles('SUPER_ADMIN'), validate(createSkillSchema), handler.createSkillHandler);
router.patch('/:id', authenticate, requireRoles('SUPER_ADMIN'), validate(updateSkillSchema), handler.updateSkillHandler);
router.delete('/:id', authenticate, requireRoles('SUPER_ADMIN'), handler.deleteSkillHandler);

export default router;

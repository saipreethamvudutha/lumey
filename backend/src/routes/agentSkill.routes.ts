import { Router } from 'express';
import { authenticate } from '../middleware/authenticate';
import { requireRoles } from '../middleware/requireRoles';
import { validate } from '../middleware/validate';
import { createSkillSchema, updateSkillSchema } from '../validators/agentSkill.schema';
import { reply } from '../lib/route';
import { requireHuman } from '../middleware/requireHuman';
import { listSkillVersions } from '../services/agentSkill.service';
import * as handler from '../handlers/agentSkill.handler';

const router = Router();

// Agent skills, org-scoped, tenant from the session. Any member can read them (the task skill
// picker needs the list). Staff can write skills and change their own; an agent never can, since
// a skill is part of its instructions. The service decides who may change which skill.
const write = [authenticate, requireHuman, requireRoles('SUPER_ADMIN', 'ADMIN', 'PRODUCT_MANAGER', 'ENGINEER', 'TESTING')];
router.get('/', authenticate, handler.listSkillsHandler);
router.get('/:id', authenticate, handler.getSkillHandler);
router.get('/:id/versions', write, reply((req) => listSkillVersions(req.user!.organizationId, req.params.id)));
router.post('/', write, validate(createSkillSchema), handler.createSkillHandler);
router.patch('/:id', write, validate(updateSkillSchema), handler.updateSkillHandler);
router.delete('/:id', write, handler.deleteSkillHandler);

export default router;

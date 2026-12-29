/**
 * Agent skill (crew) admin surface — org-scoped. The tenant boundary comes from
 * the authenticated user (`req.user.organizationId`), never the URL, so one org
 * can never read or mutate another's crew. Staff may write skills
 * and change their own; the service holds the rules; reads are open to any member (the task skill picker needs the list).
 */
import type { Request, Response, NextFunction } from 'express';
import {
  listSkills,
  getSkill,
  createSkill,
  updateSkill,
  deleteSkill,
} from '../services/agentSkill.service';
import { viewerCanSeeAgents } from '../lib/agentVisibility';
import { logActivity } from '../services/activity.service';

export async function listSkillsHandler(req: Request, res: Response, next: NextFunction) {
  try {
    res.json({ success: true, data: await listSkills(req.user!.organizationId, viewerCanSeeAgents(req.user)) });
  } catch (err) {
    next(err);
  }
}

export async function getSkillHandler(req: Request, res: Response, next: NextFunction) {
  try {
    res.json({ success: true, data: await getSkill(req.user!.organizationId, req.params.id) });
  } catch (err) {
    next(err);
  }
}

export async function createSkillHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const skill = await createSkill(req.user!, req.body);
    await logActivity({
      userId: req.user!.id,
      action: 'created_agent_skill',
      targetType: 'agent_skill',
      targetId: skill.id,
      details: { name: skill.name, slug: skill.slug },
    });
    res.status(201).json({ success: true, data: skill });
  } catch (err) {
    next(err);
  }
}

export async function updateSkillHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const skill = await updateSkill(req.user!, req.params.id, req.body);
    await logActivity({
      userId: req.user!.id,
      action: 'updated_agent_skill',
      targetType: 'agent_skill',
      targetId: skill.id,
      details: { fields: Object.keys(req.body) },
    });
    res.json({ success: true, data: skill });
  } catch (err) {
    next(err);
  }
}

export async function deleteSkillHandler(req: Request, res: Response, next: NextFunction) {
  try {
    await deleteSkill(req.user!, req.params.id);
    await logActivity({
      userId: req.user!.id,
      action: 'deleted_agent_skill',
      targetType: 'agent_skill',
      targetId: req.params.id,
    });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
}

/**
 * Setup readiness handler — what a first-time deployment needs to know before
 * it can run an agent.
 *
 * Org comes from the authenticated user, never the URL, so one org can never
 * inspect another's provisioning (same rule as the skill handlers).
 */
import type { Request, Response, NextFunction } from 'express';
import prisma from '../config/database';
import { getSetupReadiness } from '../services/setupReadiness.service';

export async function readinessHandler(req: Request, res: Response, next: NextFunction) {
  try {
    res.json({ success: true, data: await getSetupReadiness(prisma, req.user!.organizationId) });
  } catch (err) {
    next(err);
  }
}

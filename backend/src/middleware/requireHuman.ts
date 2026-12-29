import { Request, Response, NextFunction } from 'express';
import { UserType } from '@prisma/client';
import { securityLogger } from '../lib/logger';

/**
 * Refuse agent accounts. For the endpoints that ARE the human checkpoint
 * (approving an action, answering a question, changing an agent's policy), a role
 * permission is not enough: agents hold staff roles too, so without this an agent
 * could approve its own pull request or lift its own limits.
 */
export function requireHuman(req: Request, res: Response, next: NextFunction) {
  if (!req.user) {
    res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
    return;
  }
  if (req.user.userType === UserType.AGENT) {
    securityLogger.warn({ event: 'agent_on_human_gate', userId: req.user.id, method: req.method, path: req.originalUrl }, 'agent refused at a human-only checkpoint');
    res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Only a person can do this' } });
    return;
  }
  next();
}

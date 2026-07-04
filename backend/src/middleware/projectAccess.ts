import { Request, Response, NextFunction } from 'express';
import prisma from '../config/database';
import { checkPermission } from '../services/rbac.service';
import { logger } from '../lib/logger';

/**
 * Enforces "must be a project member" for routes that operate on a single
 * project. Reads the project id from `req.params.id` or `req.params.projectId`.
 *
 * Hardened (QA finding #7): if neither param is present, the request is
 * REJECTED with 500 — previously it silently called `next()` and let a future
 * route with a different param name bypass membership entirely.
 */
export async function projectAccess(req: Request, res: Response, next: NextFunction) {
  if (!req.user) {
    res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
    return;
  }

  // ─── Tenancy (PR1): the org boundary binds EVERYONE, including admins ───
  // `project.view_all` means "all projects in YOUR organization", never
  // across tenants. A cross-org project id answers 404 (not 403) so one
  // tenant can't even probe for the existence of another tenant's projects.
  const paramProjectId = req.params.id || req.params.projectId;
  if (paramProjectId) {
    const project = await prisma.project.findUnique({
      where: { id: paramProjectId },
      select: { organizationId: true },
    });
    if (project && project.organizationId !== req.user.organizationId) {
      res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } });
      return;
    }
    // A nonexistent project falls through to the pre-tenancy behavior below
    // (admins reach the handler's own 404; non-members get the same 403 as
    // before) so same-org semantics stay byte-for-byte identical.
  }

  // Permission `project.view_all` (super admins) bypasses membership —
  // within their own organization (guaranteed by the gate above).
  const canViewAllProjects = await checkPermission(req.user.role, 'project.view_all');
  if (canViewAllProjects) {
    return next();
  }

  const projectId = paramProjectId;
  if (!projectId) {
    // This is a configuration bug — the middleware was mounted on a route
    // whose param doesn't fit the convention. Fail loudly so QA catches it
    // in dev rather than silently letting all auth'd users through in prod.
    logger.error({ method: req.method, path: req.originalUrl }, '[projectAccess] missing :id/:projectId param');
    res.status(500).json({ success: false, error: { code: 'CONFIG_ERROR', message: 'Project access misconfigured' } });
    return;
  }

  const membership = await prisma.projectMember.findUnique({
    where: { userId_projectId: { userId: req.user.id, projectId } },
  });

  if (!membership) {
    res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Not a member of this project' } });
    return;
  }

  next();
}

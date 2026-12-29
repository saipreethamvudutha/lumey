import { Request, Response, NextFunction } from 'express';
import prisma from '../config/database';
import { NotFoundError } from '../utils/errors';

/** The person in `:id` must belong to the caller's own organization. Others do not exist, as far as this caller can tell. */
export async function sameOrganization(req: Request, _res: Response, next: NextFunction) {
  try {
    const found = await prisma.user.findFirst({ where: { id: req.params.id, organizationId: req.user!.organizationId }, select: { id: true } });
    next(found ? undefined : new NotFoundError('User'));
  } catch (err) { next(err); }
}

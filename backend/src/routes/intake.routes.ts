/**
 * The generic intake endpoint — the public front door for work items from
 * Slack workflows, email relays, support tools, or anything else that can POST.
 *
 * Auth: a deployment-wide shared secret in `X-Lumey-Intake-Token`, compared
 * constant-time against `LUMEY_INTAKE_TOKEN`. Unset token = the endpoint is OFF
 * (503) — intake is opt-in per deployment, never accidentally open. This is the
 * same trust posture as the SCIM bearer token: a machine credential for a
 * machine caller, no user session involved.
 */
import { Router } from 'express';
import type { Request, Response, NextFunction } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { TaskPriority } from '@prisma/client';
import { validate } from '../middleware/validate';
import { ingestIntakeItem } from '../services/intake.service';

const router = Router();

function tokenMatches(presented: string | undefined, expected: string): boolean {
  if (!presented) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function requireIntakeToken(req: Request, res: Response, next: NextFunction) {
  const expected = process.env.LUMEY_INTAKE_TOKEN;
  if (!expected) {
    res.status(503).json({ success: false, error: 'Intake is not enabled on this deployment (LUMEY_INTAKE_TOKEN unset).' });
    return;
  }
  const presented = req.header('x-lumey-intake-token');
  if (!tokenMatches(presented, expected)) {
    res.status(401).json({ success: false, error: 'Invalid intake token.' });
    return;
  }
  next();
}

const intakeSchema = z.object({
  body: z.object({
    projectId: z.string().uuid().optional(),
    projectSlug: z.string().min(1).max(100).optional(),
    title: z.string().min(1).max(200),
    description: z.string().max(10_000).optional(),
    source: z.string().max(24).optional(),
    priority: z.nativeEnum(TaskPriority).optional(),
    submittedBy: z.string().max(200).optional(),
    externalRef: z.string().max(120).optional(),
  }).refine((b) => b.projectId || b.projectSlug, { message: 'projectId or projectSlug is required' }),
});

router.post('/', requireIntakeToken, validate(intakeSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await ingestIntakeItem(req.body);
    res.status(result.duplicate ? 200 : 201).json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
});

export default router;

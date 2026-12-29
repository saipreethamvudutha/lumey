/**
 * Whether a stuck local run may continue on the hosted API model. Kept in
 * `Organization.settings.apiFallback`; `LUMEY_API_FALLBACK` is the default for
 * organizations that have not chosen. Anything unrecognised means `off`.
 */
import prisma from '../config/database';
import { NotFoundError } from '../utils/errors';

export const API_FALLBACK_MODES = ['off', 'ask', 'auto'] as const;
export type ApiFallbackMode = (typeof API_FALLBACK_MODES)[number];

const asMode = (v: unknown): ApiFallbackMode | null => API_FALLBACK_MODES.find((m) => m === v) ?? null;

export async function getApiFallbackMode(organizationId: string, env: NodeJS.ProcessEnv = process.env): Promise<ApiFallbackMode> {
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { settings: true } });
  if (!org) return 'off';
  const saved = (org.settings as Record<string, unknown> | null)?.apiFallback;
  if (saved !== undefined) return asMode(saved) ?? 'off';
  return asMode(env.LUMEY_API_FALLBACK?.trim().toLowerCase()) ?? 'off';
}

export async function setApiFallbackMode(organizationId: string, mode: ApiFallbackMode): Promise<void> {
  // One statement, so a simultaneous change to another setting is not lost.
  const changed = await prisma.$executeRaw`
    UPDATE "organizations"
    SET "settings" = COALESCE("settings", '{}'::jsonb) || jsonb_build_object('apiFallback', ${mode}::text), "updatedAt" = NOW()
    WHERE "id" = ${organizationId}`;
  if (changed === 0) throw new NotFoundError('Organization');
}

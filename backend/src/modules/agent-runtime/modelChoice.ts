/**
 * Which models a person may pick for an agent or a mission. The list is made from what is really
 * connected and installed, and the same rules check a choice when it is saved: a model that is not
 * there, or one that costs money picked by someone who may not spend it, is refused.
 */
import { UserRole } from '@prisma/client';
import prisma from '../../config/database';
import { envWithOrgProviders, extraConnections } from '../../services/modelProviderConfig.service';
import { ForbiddenError, ValidationError } from '../../utils/errors';
import { localModels, type Fit } from './localModels';
import { listModelProviders, type ModelProviderKind } from './runtime/model/modelProviders';
import { rulesOverChoice, type RouteRuleNotice } from './runtime/model/routingPolicy';

export interface ModelRef {
  tier: ModelProviderKind;
  name: string;
}

export interface ModelChoice extends ModelRef {
  /** Runs outside this workspace's own machines, and is billed. */
  readonly hosted: boolean;
  /** What agents use when nobody picks. */
  readonly isDefault: boolean;
  /** The connection's name, when it is not its tier's main one. */
  readonly connection?: string;
  /** How it runs on this computer; null when it is not here or that is unknown. */
  readonly fit: Fit | null;
  /** Why this person cannot pick it, or null when they can. */
  readonly refused: string | null;
}

const HOSTED_RULE = 'A hosted model sends work to an outside service and costs money, so only a super admin can choose it.';

const cache = new Map<string, { at: number; value: Promise<Omit<ModelChoice, 'refused'>[]> }>();
const FRESH_MS = 15_000;

async function available(organizationId: string): Promise<Omit<ModelChoice, 'refused'>[]> {
  const env = await envWithOrgProviders(organizationId);
  const out: Omit<ModelChoice, 'refused'>[] = [];
  for (const p of listModelProviders(env)) {
    if (!p.configured || !p.model) continue;
    out.push({ tier: p.kind, name: p.model, hosted: p.kind === 'FRONTIER', isDefault: p.isDefault, fit: null });
    if (p.kind !== 'LOCAL') continue;
    for (const m of (await localModels(env)).installed) {
      const same = out.findIndex((x) => x.tier === 'LOCAL' && x.name === m.name);
      if (same >= 0) out[same] = { ...out[same], fit: m.fit };
      else if (m.supportsTools) out.push({ tier: 'LOCAL', name: m.name, hosted: false, isDefault: false, fit: m.fit });
    }
  }
  // The same model can be connected twice; the gateway then uses the first one that has it.
  for (const e of await extraConnections(organizationId, env)) {
    if (!out.some((x) => x.tier === e.kind && x.name === e.model)) out.push({ tier: e.kind, name: e.model, hosted: e.kind === 'FRONTIER', isDefault: false, fit: null, connection: e.label });
  }
  return out;
}

export async function modelChoices(viewer: { organizationId: string; role: UserRole }): Promise<ModelChoice[]> {
  const hit = cache.get(viewer.organizationId);
  const value = hit && Date.now() - hit.at < FRESH_MS ? hit.value : available(viewer.organizationId);
  if (value !== hit?.value) {
    cache.set(viewer.organizationId, { at: Date.now(), value });
    value.catch(() => cache.delete(viewer.organizationId));
  }
  return (await value).map((m) => ({ ...m, refused: m.hosted && viewer.role !== UserRole.SUPER_ADMIN ? HOSTED_RULE : m.fit === 'too-big' ? 'Too big for this computer.' : null }));
}

/** Throws unless this person may pick this model now. */
export async function assertModelChoice(viewer: { organizationId: string; role: UserRole }, pick: ModelRef): Promise<void> {
  cache.delete(viewer.organizationId); // checked against what is there now
  const found = (await modelChoices(viewer)).find((m) => m.tier === pick.tier && m.name === pick.name);
  if (!found) throw new ValidationError(`${pick.name} is not connected or installed here.`);
  if (found.refused) throw found.hosted ? new ForbiddenError(found.refused) : new ValidationError(found.refused);
}

/** Gateway rules that beat a model picked for this work. Ids from elsewhere simply match nothing. */
export async function rulesOverModelChoice(organizationId: string, on: { projectId?: string; agentIds?: string[]; taskId?: string }): Promise<RouteRuleNotice[]> {
  const task = on.taskId ? await prisma.task.findFirst({ where: { id: on.taskId, project: { organizationId } }, select: { taskType: true, priority: true, labels: true, projectId: true } }) : null;
  return rulesOverChoice(organizationId, { projectId: task?.projectId ?? on.projectId, agentIds: on.agentIds, task }, await envWithOrgProviders(organizationId));
}

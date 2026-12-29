/**
 * Agent policy — per-agent governance. The receipt (P4.1) proves what a run
 * *did*; this controls what an agent is *allowed* to do: a kill-switch, a tool
 * allowlist (least privilege), and per-run token/step ceilings (the circuit
 * breaker). Absent ⇒ unrestricted, so existing agents are unaffected.
 *
 * `resolveEffectivePolicy` is the single read used by the orchestrator (start
 * gate), the native adapter (tool filtering + budget), and the API — it always
 * returns a fully-defaulted shape so callers never branch on "no row".
 */
import prisma from '../config/database';
import { Prisma, UserType } from '@prisma/client';
import { NotFoundError, ValidationError } from '../utils/errors';
import type { ModelProviderKind } from '../modules/agent-runtime/runtime/model/modelProviders';

export const MODEL_TIERS: readonly ModelProviderKind[] = ['LOCAL', 'SELF_HOSTED', 'FRONTIER'];

export interface EffectivePolicy {
  /** False = kill-switch: the agent may not start runs, and its live runs are stopped. */
  readonly enabled: boolean;
  /** If set, the ONLY tools the agent may use; null = all tools. */
  readonly allowedTools: string[] | null;
  /** Per-run token ceiling (circuit breaker); null = runtime default. */
  readonly maxRunTokens: number | null;
  /** Per-run step ceiling; null = runtime default. */
  readonly maxRunSteps: number | null;
  /** Sub-agent (delegate) worker token ceiling; null = runtime default (60k). */
  readonly subAgentMaxTokens: number | null;
  /** Sub-agent (delegate) worker step ceiling; null = runtime default (8). */
  readonly subAgentMaxSteps: number | null;
  /** Preferred model id (stored now; Fleet routing consumes it in P5). */
  readonly model: string | null;
  /** The tier that serves `model`; null = match by name only. */
  readonly modelTier: ModelProviderKind | null;
  /** May its work move its card on the board? Never to Done. */
  readonly canMoveCards: boolean;
  /** May it start on ready cards assigned to it without a person pressing Run? */
  readonly autonomous: boolean;
  /** Tokens it may use in 24 hours outside missions; null = no limit. */
  readonly maxDailyTokens: number | null;
}

const UNRESTRICTED: EffectivePolicy = {
  enabled: true,
  allowedTools: null,
  maxRunTokens: null,
  maxRunSteps: null,
  subAgentMaxTokens: null,
  subAgentMaxSteps: null,
  model: null,
  modelTier: null,
  canMoveCards: true,
  autonomous: false,
  maxDailyTokens: null,
};

/**
 * Throw NotFound unless the agent belongs to this organization. The API calls it
 * before reading or writing a policy, so one tenant's admin cannot see, loosen or
 * switch off another tenant's agent, or tell that it exists.
 */
export async function assertAgentInOrg(agentId: string, organizationId: string): Promise<void> {
  const agent = await prisma.user.findFirst({ where: { id: agentId, organizationId }, select: { id: true } });
  if (!agent) throw new NotFoundError('Agent');
}

/** The agent's effective policy, fully defaulted (unrestricted when no row). */
export async function resolveEffectivePolicy(agentId: string): Promise<EffectivePolicy> {
  const row = await prisma.agentPolicy.findUnique({ where: { userId: agentId } });
  if (!row) return UNRESTRICTED;
  return {
    enabled: row.enabled,
    allowedTools: Array.isArray(row.allowedTools) ? (row.allowedTools as string[]) : null,
    maxRunTokens: row.maxRunTokens,
    maxRunSteps: row.maxRunSteps,
    subAgentMaxTokens: row.subAgentMaxTokens,
    subAgentMaxSteps: row.subAgentMaxSteps,
    model: row.model,
    modelTier: (row.modelTier as ModelProviderKind | null) ?? null,
    canMoveCards: row.canMoveCards,
    autonomous: row.autonomous,
    maxDailyTokens: row.maxDailyTokens,
  };
}

export interface AgentPolicyInput {
  enabled?: boolean;
  /** string[] to set an allowlist, null to clear it (all tools). */
  allowedTools?: string[] | null;
  maxRunTokens?: number | null;
  maxRunSteps?: number | null;
  subAgentMaxTokens?: number | null;
  subAgentMaxSteps?: number | null;
  model?: string | null;
  modelTier?: ModelProviderKind | null;
  canMoveCards?: boolean;
  autonomous?: boolean;
  maxDailyTokens?: number | null;
}

/**
 * Create or update an agent's policy. Only AGENT users may carry one.
 *
 * Every write also appends an immutable `AgentPolicyVersion` snapshot (PR4) —
 * the same transaction, so there is never a policy state that isn't in the
 * history. `changedById` records who made the change (null only for legacy
 * internal callers).
 */
export async function upsertAgentPolicy(agentId: string, input: AgentPolicyInput, changedById?: string) {
  const user = await prisma.user.findUnique({ where: { id: agentId }, select: { userType: true } });
  if (!user) throw new NotFoundError('Agent');
  if (user.userType !== UserType.AGENT) throw new ValidationError('Policies apply only to agent users.');
  if (input.allowedTools && input.allowedTools.some((t) => typeof t !== 'string')) {
    throw new ValidationError('allowedTools must be an array of tool names.');
  }
  for (const [key, value] of [
    ['maxRunTokens', input.maxRunTokens],
    ['maxRunSteps', input.maxRunSteps],
    ['subAgentMaxTokens', input.subAgentMaxTokens],
    ['subAgentMaxSteps', input.subAgentMaxSteps],
    ['maxDailyTokens', input.maxDailyTokens],
  ] as const) {
    if (value != null && (!Number.isInteger(value) || value <= 0)) {
      throw new ValidationError(`${key} must be a positive integer.`);
    }
  }

  if (input.modelTier && !MODEL_TIERS.includes(input.modelTier)) throw new ValidationError('modelTier must be LOCAL, SELF_HOSTED or FRONTIER.');
  for (const key of ['canMoveCards', 'autonomous'] as const) {
    if (input[key] !== undefined && typeof input[key] !== 'boolean') throw new ValidationError(`${key} must be true or false.`);
  }
  // A tier belongs to the model it was chosen with, never to the next one.
  const modelTier = input.model !== undefined ? input.modelTier ?? null : input.modelTier;

  // Prisma distinguishes "leave unchanged" (undefined) from "clear" (JsonNull/null).
  const tools: Prisma.AgentPolicyUpdateInput['allowedTools'] =
    input.allowedTools === undefined ? undefined : input.allowedTools === null ? Prisma.JsonNull : input.allowedTools;

  return prisma.$transaction(async (tx) => {
    const policy = await tx.agentPolicy.upsert({
      where: { userId: agentId },
      create: {
        userId: agentId,
        enabled: input.enabled ?? true,
        allowedTools: input.allowedTools ?? Prisma.JsonNull,
        maxRunTokens: input.maxRunTokens ?? null,
        maxRunSteps: input.maxRunSteps ?? null,
        subAgentMaxTokens: input.subAgentMaxTokens ?? null,
        subAgentMaxSteps: input.subAgentMaxSteps ?? null,
        model: input.model ?? null,
        modelTier: modelTier ?? null,
        canMoveCards: input.canMoveCards ?? true,
        autonomous: input.autonomous ?? false,
        maxDailyTokens: input.maxDailyTokens ?? null,
      },
      update: {
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(tools !== undefined ? { allowedTools: tools } : {}),
        ...(input.maxRunTokens !== undefined ? { maxRunTokens: input.maxRunTokens } : {}),
        ...(input.maxRunSteps !== undefined ? { maxRunSteps: input.maxRunSteps } : {}),
        ...(input.subAgentMaxTokens !== undefined ? { subAgentMaxTokens: input.subAgentMaxTokens } : {}),
        ...(input.subAgentMaxSteps !== undefined ? { subAgentMaxSteps: input.subAgentMaxSteps } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(modelTier !== undefined ? { modelTier } : {}),
        ...(input.canMoveCards !== undefined ? { canMoveCards: input.canMoveCards } : {}),
        ...(input.autonomous !== undefined ? { autonomous: input.autonomous } : {}),
        ...(input.maxDailyTokens !== undefined ? { maxDailyTokens: input.maxDailyTokens } : {}),
      },
    });

    // Snapshot the RESULTING state (not the patch) — each version row is a
    // complete, self-describing policy an auditor can read without replaying
    // the sequence of partial updates.
    const latest = await tx.agentPolicyVersion.aggregate({
      where: { agentPolicyId: policy.id },
      _max: { version: true },
    });
    await tx.agentPolicyVersion.create({
      data: {
        agentPolicyId: policy.id,
        version: (latest._max.version ?? 0) + 1,
        snapshot: {
          enabled: policy.enabled,
          allowedTools: Array.isArray(policy.allowedTools) ? policy.allowedTools : null,
          maxRunTokens: policy.maxRunTokens,
          maxRunSteps: policy.maxRunSteps,
          subAgentMaxTokens: policy.subAgentMaxTokens,
          subAgentMaxSteps: policy.subAgentMaxSteps,
          model: policy.model,
          modelTier: policy.modelTier,
          canMoveCards: policy.canMoveCards,
          autonomous: policy.autonomous,
          maxDailyTokens: policy.maxDailyTokens,
        } as Prisma.InputJsonValue,
        changedById: changedById ?? null,
      },
    });

    return policy;
  });
}

/**
 * The agent's policy change history, newest first — version number, the full
 * snapshot at that point, when, and by whom (name resolved for display; null
 * for changes made before attribution existed or by deleted users).
 */
export async function listAgentPolicyVersions(agentId: string) {
  const policy = await prisma.agentPolicy.findUnique({ where: { userId: agentId }, select: { id: true } });
  if (!policy) return [];
  const versions = await prisma.agentPolicyVersion.findMany({
    where: { agentPolicyId: policy.id },
    orderBy: { version: 'desc' },
  });
  const changerIds = [...new Set(versions.map((v) => v.changedById).filter((id): id is string => !!id))];
  const changers = changerIds.length
    ? await prisma.user.findMany({ where: { id: { in: changerIds } }, select: { id: true, name: true } })
    : [];
  const nameById = new Map(changers.map((u) => [u.id, u.name]));
  return versions.map((v) => ({
    id: v.id,
    version: v.version,
    snapshot: v.snapshot,
    createdAt: v.createdAt,
    changedBy: v.changedById ? { id: v.changedById, name: nameById.get(v.changedById) ?? null } : null,
  }));
}

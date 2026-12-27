/**
 * The opt-in way out for a local run that is stuck: finish it on the hosted API model.
 *
 * Off unless an organization turns it on, because the task and code then leave the
 * network and may cost money. Never offered when
 *   - the run is already on the hosted tier, or none is configured;
 *   - the task has a `privacy:` label (other than `privacy:public`);
 *   - a strict route policy that covers the run does not list the hosted tier;
 *   - the monthly spend limit is used up;
 *   - any of that cannot be read. No answer means no.
 */
import prisma from '../../../../config/database';
import { logger } from '../../../../lib/logger';
import { recordRouteDecision } from '../../../../observability/metrics';
import { getApiFallbackMode } from '../../../../services/apiFallback.service';
import { checkFrontierBudget } from '../../../../services/gatewayBudget.service';
import { envWithOrgProviders } from '../../../../services/modelProviderConfig.service';
import { connectModel } from './factory';
import { listModelProviders } from './modelProviders';
import { matchesRules, type FallbackRules, type MatchRules, type RouteRequestContext, type RouteTarget } from './routingPolicy';
import type { ModelClient } from './types';

export interface StepUpOffer {
  readonly label: string;
  readonly ask: boolean;
  readonly connect: () => Promise<ModelClient>;
}

export async function resolveStepUp(
  ctx: RouteRequestContext,
  currentKind: string | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<StepUpOffer | null> {
  if (!ctx.organizationId || currentKind === 'FRONTIER') return null;
  try {
    const mode = await getApiFallbackMode(ctx.organizationId, baseEnv);
    if (mode === 'off') return null;
    if (ctx.labels?.some((l) => /^privacy:/i.test(l) && !/^privacy:public$/i.test(l))) return null;

    const env = await envWithOrgProviders(ctx.organizationId, baseEnv);
    const hosted = listModelProviders(env).find((p) => p.kind === 'FRONTIER');
    if (!hosted?.configured || !hosted.model) return null;

    const policies = await prisma.modelRoutePolicy.findMany({ where: { organizationId: ctx.organizationId, enabled: true }, orderBy: { createdAt: 'asc' } });
    let model = hosted.model;
    for (const policy of policies) {
      if (!matchesRules((policy.matchRules ?? {}) as MatchRules, ctx)) continue;
      const target = ((Array.isArray(policy.orderedTargets) ? policy.orderedTargets : []) as unknown as RouteTarget[]).find((t) => t.kind === 'FRONTIER');
      if (!target && ((policy.fallbackRules ?? {}) as FallbackRules).strict) return null;
      if (target?.model) model = target.model;
      break; // the first match is the one that routed this run
    }
    if (!(await checkFrontierBudget(ctx.organizationId, ctx.agentId)).allowed) return null;

    const ask = mode === 'ask';
    return {
      label: `${model}${hosted.endpoint ? ` at ${hosted.endpoint}` : ''}`,
      ask,
      connect: async () => {
        const budget = await checkFrontierBudget(ctx.organizationId, ctx.agentId); // it may have run out while a person decided
        if (!budget.allowed) throw new Error(budget.reason ?? 'the monthly API spend limit is reached');
        recordRouteDecision('step-up', null);
        return connectModel('FRONTIER', model, env, {
          organizationId: ctx.organizationId,
          runId: ctx.runId,
          agentId: ctx.agentId,
          decision: {
            source: 'step-up',
            reason: `the run got stuck on ${currentKind ?? 'its first model'} → hosted API model (${ask ? 'approved by a person' : 'allowed automatically by the organization'})`,
          },
        });
      },
    };
  } catch (err) {
    logger.warn({ err, runId: ctx.runId }, '[gateway] could not check whether this run may use the API model — staying local');
    return null;
  }
}

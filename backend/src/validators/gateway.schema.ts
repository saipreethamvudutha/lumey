/**
 * Gateway 2.0 (PR6) request validation. Shapes match the routing engine's
 * vocabulary (runtime/model/routingPolicy.ts) — validated HERE so a typo'd
 * policy 422s at authoring time instead of silently never matching.
 * validate() middleware parses { body, query, params } wrappers.
 */
import { z } from 'zod';

const matchRules = z
  .object({
    taskType: z.enum(['FEATURE', 'BUG', 'CHORE', 'SPIKE']).optional(),
    priority: z.enum(['P0', 'P1', 'P2', 'P3']).optional(),
    projectId: z.guid().optional(),
    agentId: z.guid().optional(),
    labels: z.array(z.string().min(1).max(100)).max(20).optional(),
  })
  .strict();

const target = z
  .object({
    kind: z.enum(['LOCAL', 'SELF_HOSTED', 'FRONTIER']),
    model: z.string().min(1).max(200).optional(),
  })
  .strict();

const fallbackRules = z
  .object({
    onUnreachable: z.enum(['next-target', 'stay']).optional(),
    // Strict routing: confine to this policy's orderedTargets; never silently
    // drop to default routing or another provider. See routingPolicy.ts.
    strict: z.boolean().optional(),
  })
  .strict();

const budgetRules = z
  .object({
    monthlyUsdMicros: z.number().int().nonnegative().optional(),
    perAgentMonthlyUsdMicros: z.number().int().nonnegative().optional(),
  })
  .strict();

const policyBody = z.object({
  name: z.string().min(1).max(120),
  enabled: z.boolean().optional(),
  matchRules: matchRules.optional(),
  orderedTargets: z.array(target).min(1).max(6),
  fallbackRules: fallbackRules.optional(),
  budgetRules: budgetRules.optional(),
});

export const createRoutePolicySchema = z.object({
  body: policyBody,
});

export const updateRoutePolicySchema = z.object({
  params: z.object({ id: z.guid() }),
  body: policyBody.partial(),
});

export const apiFallbackSchema = z.object({
  body: z.object({ mode: z.enum(['off', 'ask', 'auto']) }).strict(),
});

export const gatewayWindowSchema = z.object({
  query: z.object({
    days: z.coerce.number().int().min(1).max(90).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  }),
});

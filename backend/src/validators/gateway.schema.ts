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
    connectionId: z.guid().optional(),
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

// Millionths of a dollar per million tokens.
const amount = z.number().int().min(0).max(2_000_000_000);
const connection = z.object({
  label: z.string().trim().max(60).nullable(),
  baseUrl: z.string().trim().max(500).nullable(),
  model: z.string().trim().min(1).max(200),
  apiKey: z.string().min(1).max(1_000).nullable(),
  enabled: z.boolean(),
  backup: z.boolean(),
  price: z.object({ input: amount, output: amount, cached: amount.nullable() }).strict().nullable(),
  maxConcurrentRequests: z.number().int().min(1).max(1_000).nullable(),
}).partial().required({ model: true });

export const addConnectionSchema = z.object({ body: connection.extend({ kind: z.enum(['SELF_HOSTED', 'FRONTIER']) }).strict() });
export const updateConnectionSchema = z.object({ params: z.object({ id: z.guid() }), body: connection.strict() });

const minute = z.number().int().min(1).max(2_000_000_000).nullable();
const month = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable();
export const saveLimitSchema = z.object({
  body: z.object({
    scope: z.enum(['ORGANIZATION', 'PROJECT', 'TEAM', 'PERSON', 'AGENT']),
    scopeId: z.string().max(100).optional(),
    monthlyUsdMicros: month.optional(), monthlyTokens: month.optional(), requestsPerMinute: minute.optional(), tokensPerMinute: minute.optional(),
    enabled: z.boolean().optional(),
  }).strict(),
});
export const usageBySchema = z.object({
  query: z.object({ by: z.enum(['PROJECT', 'TEAM', 'PERSON', 'AGENT']), days: z.coerce.number().int().min(1).max(90).default(30) }),
});

export const gatewayWindowSchema = z.object({
  query: z.object({
    days: z.coerce.number().int().min(1).max(90).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  }),
});

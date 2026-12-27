import { z } from 'zod';
import { registry, successEnvelope } from './registry';

/** OpenAPI spec for the AI Gateway 2.0 admin surface (PR6). */

const TargetSchema = z.object({
  kind: z.enum(['LOCAL', 'SELF_HOSTED', 'FRONTIER']),
  model: z.string().optional().openapi({ description: 'Pin a model; omitted = the tier default.' }),
});

const RoutePolicySchema = z
  .object({
    id: z.guid(),
    name: z.string(),
    enabled: z.boolean(),
    matchRules: z.record(z.string(), z.unknown()).openapi({ description: 'taskType / priority / projectId / agentId / labels — AND-ed; labels match on any overlap.' }),
    orderedTargets: z.array(TargetSchema),
    fallbackRules: z.record(z.string(), z.unknown()),
    budgetRules: z.record(z.string(), z.unknown()).openapi({ description: 'monthlyUsdMicros / perAgentMonthlyUsdMicros — frontier spend ceilings, most restrictive wins.' }),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('ModelRoutePolicy');

const RouteDecisionSchema = z
  .object({
    source: z.string().openapi({ description: 'route-policy | agent-policy | default | fallback' }),
    reason: z.string(),
    policyId: z.string().nullable().optional(),
    policyName: z.string().nullable().optional(),
    candidatesTried: z.array(z.string()).optional(),
    fallback: z.object({ from: z.string(), to: z.string(), reason: z.string() }).nullable().optional(),
  })
  .openapi('RouteDecision');

const RequestLogRowSchema = z
  .object({
    id: z.guid(),
    runId: z.string().nullable(),
    providerKind: z.string(),
    model: z.string(),
    outcome: z.string(),
    routeDecision: RouteDecisionSchema,
    latencyMs: z.number().int().nullable(),
    inputTokens: z.number().int().nullable(),
    outputTokens: z.number().int().nullable(),
    cachedInputTokens: z
      .number()
      .int()
      .nullable()
      .openapi({ description: 'Subset of inputTokens served from the provider cache. null = the provider reported no cache detail, which is not the same as 0 (a reported miss).' }),
    estimatedCostUsdMicros: z.number().int().nullable().openapi({ description: 'USD micros; null = pricing unknown (never guessed). Sovereign tiers are 0.' }),
    createdAt: z.string(),
  })
  .openapi('ModelRequestLogRow');

const BucketSchema = z.object({
  requests: z.number().int(),
  errors: z.number().int(),
  fallbacks: z.number().int(),
  latencyP50Ms: z.number().nullable(),
  latencyP95Ms: z.number().nullable(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  cachedInputTokens: z.number().int().openapi({ description: 'Sum of input tokens served from cache, over requests where the provider reported cache detail.' }),
  cacheEligibleInputTokens: z
    .number()
    .int()
    .openapi({ description: 'Input tokens on those same requests — the correct denominator for a hit rate. Dividing by total inputTokens instead understates it whenever some providers report cache detail and others do not.' }),
  cacheReportedRequests: z
    .number()
    .int()
    .openapi({ description: 'Requests whose provider reported cache detail. Read the hit rate against THIS, not against requests — 0 cached over 0 reported means "not visible", not "not cached".' }),
  costUsdMicros: z.number().int(),
  unpricedRequests: z.number().int(),
});

const GatewaySummarySchema = z
  .object({
    windowDays: z.number().int(),
    total: BucketSchema,
    byKind: z.array(BucketSchema.extend({ kind: z.string() })),
    byModel: z.array(BucketSchema.extend({ model: z.string() })),
    dailyCost: z.array(z.object({ date: z.string(), usdMicros: z.number().int() })),
    budget: z.object({
      allowed: z.boolean(),
      reason: z.string().nullable(),
      orgSpendUsdMicros: z.number().int(),
      orgLimitUsdMicros: z.number().int().nullable(),
      agentSpendUsdMicros: z.number().int().nullable(),
      agentLimitUsdMicros: z.number().int().nullable(),
    }),
  })
  .openapi('GatewaySummary');

registry.registerPath({
  method: 'get',
  path: '/gateway/route-policies',
  tags: ['Gateway'],
  summary: 'List the org’s model route policies (evaluation order)',
  responses: { 200: { description: 'Policies in evaluation order (oldest first)', content: { 'application/json': { schema: successEnvelope(z.array(RoutePolicySchema)) } } } },
});

registry.registerPath({
  method: 'post',
  path: '/gateway/route-policies',
  tags: ['Gateway'],
  summary: 'Create a route policy (SUPER_ADMIN, audited)',
  responses: { 201: { description: 'The created policy', content: { 'application/json': { schema: successEnvelope(RoutePolicySchema) } } } },
});

const ApiFallbackSchema = z
  .object({ mode: z.enum(['off', 'ask', 'auto']).openapi({ description: 'off: a stuck run comes back to a person. ask: a person approves each move to the hosted model. auto: it moves by itself.' }) })
  .openapi('ApiFallback');

registry.registerPath({
  method: 'get',
  path: '/gateway/api-fallback',
  tags: ['Gateway'],
  summary: 'Whether a stuck local run may continue on the hosted API model',
  responses: { 200: { description: 'The current mode', content: { 'application/json': { schema: successEnvelope(ApiFallbackSchema) } } } },
});

registry.registerPath({
  method: 'put',
  path: '/gateway/api-fallback',
  tags: ['Gateway'],
  summary: 'Set whether a stuck local run may use the hosted API model (SUPER_ADMIN, audited)',
  request: { body: { content: { 'application/json': { schema: ApiFallbackSchema } } } },
  responses: { 200: { description: 'The new mode', content: { 'application/json': { schema: successEnvelope(ApiFallbackSchema) } } } },
});

registry.registerPath({
  method: 'get',
  path: '/gateway/requests',
  tags: ['Gateway'],
  summary: 'Recent model requests with their explainable route decisions',
  responses: { 200: { description: 'Recent requests, newest first', content: { 'application/json': { schema: successEnvelope(z.array(RequestLogRowSchema)) } } } },
});

registry.registerPath({
  method: 'get',
  path: '/gateway/summary',
  tags: ['Gateway'],
  summary: 'Gateway rollup: spend, latency, failures, fallbacks, budget status',
  responses: { 200: { description: 'Windowed rollup + live budget status', content: { 'application/json': { schema: successEnvelope(GatewaySummarySchema) } } } },
});

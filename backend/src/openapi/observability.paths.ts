import { z } from 'zod';
import { registry, successEnvelope } from './registry';

/** OpenAPI spec for the observability summary (PR3). */

const SummarySchema = z
  .object({
    windowDays: z.number().int(),
    runs: z.object({
      total: z.number().int(),
      active: z.number().int(),
      succeeded: z.number().int(),
      failed: z.number().int(),
      cancelled: z.number().int(),
      successRate: z.number().nullable().openapi({ description: 'succeeded / (succeeded + failed); null when nothing finished.' }),
    }),
    duration: z.object({ medianSeconds: z.number().nullable(), p95Seconds: z.number().nullable() }),
    queueWait: z.object({ medianSeconds: z.number().nullable(), p95Seconds: z.number().nullable() }),
    tokens: z.object({ input: z.number(), output: z.number(), total: z.number() }),
    hitl: z.object({ pendingApprovals: z.number().int(), pendingClarifications: z.number().int() }),
    byModel: z.array(z.object({
      model: z.string(),
      runs: z.number().int(),
      failed: z.number().int(),
      medianSeconds: z.number().nullable(),
      tokens: z.number(),
    })),
  })
  .openapi('ObservabilitySummary');

registry.registerPath({
  method: 'get',
  path: '/observability/summary',
  tags: ['Observability'],
  summary: 'Runtime KPI rollup (success rate, durations, queue wait, tokens, HITL backlog, per-model health)',
  security: [{ BearerAuth: [] }],
  request: { query: z.object({ days: z.coerce.number().int().min(1).max(90).optional() }) },
  responses: {
    200: { description: 'The windowed summary, visibility-scoped', content: { 'application/json': { schema: successEnvelope(SummarySchema) } } },
  },
});

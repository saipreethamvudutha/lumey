/**
 * OpenTelemetry tracing (PR3) — the runtime's qualitative pulse: what a
 * single run/tool/model call actually did, exported over OTLP to whatever
 * backend you point at it (Jaeger, Tempo, Grafana Cloud, Honeycomb…).
 *
 * Deliberately minimal: NO auto-instrumentation. Spans are created explicitly
 * at the eight named points the plan calls out (run.start, run.claim,
 * run.loop.turn, tool.call, model.request, sandbox.command, github.pr.open,
 * receipt.issue) via the `withSpan` helper, so the trace tree stays curated
 * and cheap.
 *
 * Off by default: when OTEL_EXPORTER_OTLP_ENDPOINT is unset, initTracing()
 * registers nothing and @opentelemetry/api's default no-op tracer makes every
 * withSpan call effectively free. IDs (runId/taskId/…) belong HERE as span
 * attributes — never as Prometheus labels (see metrics.ts).
 */
import { trace, SpanStatusCode, type Span, type Attributes } from '@opentelemetry/api';
import { logger } from '../lib/logger';

const TRACER_NAME = 'lumey-runtime';

let initialized = false;

/**
 * Register the OTLP exporter when configured. Called once from bootstrap;
 * safe to call again (no-op). Import of the SDK happens lazily so deployments
 * that never enable tracing don't pay its startup cost.
 */
export async function initTracing(): Promise<void> {
  if (initialized) return;
  initialized = true;

  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint) {
    logger.info('tracing disabled (OTEL_EXPORTER_OTLP_ENDPOINT unset) — spans are no-ops');
    return;
  }

  try {
    const { NodeTracerProvider, BatchSpanProcessor } = await import('@opentelemetry/sdk-trace-node');
    const { OTLPTraceExporter } = await import('@opentelemetry/exporter-trace-otlp-http');
    const { resourceFromAttributes } = await import('@opentelemetry/resources');

    const provider = new NodeTracerProvider({
      resource: resourceFromAttributes({
        'service.name': process.env.OTEL_SERVICE_NAME || 'lumey-backend',
      }),
      spanProcessors: [new BatchSpanProcessor(new OTLPTraceExporter())],
    });
    provider.register();
    logger.info({ endpoint }, 'tracing enabled — exporting OTLP spans');
  } catch (err) {
    // Observability must never take the platform down.
    logger.warn({ err }, 'tracing init failed — continuing without spans (non-fatal)');
  }
}

/**
 * Run `fn` inside a span. Errors mark the span and re-throw — this helper
 * observes, never swallows. Attributes should carry the IDs (runId, taskId,
 * tool, provider kind…) that are banned from metric labels.
 */
export async function withSpan<T>(
  name: string,
  attributes: Attributes,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const tracer = trace.getTracer(TRACER_NAME);
  return tracer.startActiveSpan(name, { attributes }, async (span) => {
    try {
      const result = await fn(span);
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (err) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
      span.recordException(err instanceof Error ? err : new Error(String(err)));
      throw err;
    } finally {
      span.end();
    }
  });
}

/** The current trace id (for log correlation), or undefined when not tracing. */
export function currentTraceId(): string | undefined {
  const span = trace.getActiveSpan();
  const ctx = span?.spanContext();
  // The no-op tracer hands back an all-zeroes trace id — treat it as absent.
  return ctx && ctx.traceId !== '00000000000000000000000000000000' ? ctx.traceId : undefined;
}

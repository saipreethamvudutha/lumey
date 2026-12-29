/**
 * Prometheus metrics (PR3) — the runtime's quantitative pulse, scraped from
 * GET /metrics in the standard text format.
 *
 * CARDINALITY DISCIPLINE (the plan's hard rule, enforced here and only here):
 * label values are CLOSED ENUMS — run status, provider kind, tool name (a
 * fixed registry), outcome. Never ids, titles, prompts, emails, or repo URLs;
 * those belong on SPANS as attributes (tracing.ts), where cardinality is per
 * trace, not per time series.
 *
 * All wire points call the record* helpers below rather than touching
 * instruments directly, so the label discipline has one home.
 */
import { Registry, collectDefaultMetrics, Counter, Histogram, Gauge } from 'prom-client';

export const metricsRegistry = new Registry();

// Process/node defaults (event loop lag, heap, GC…) under the lumey_ prefix.
collectDefaultMetrics({ register: metricsRegistry, prefix: 'lumey_' });

// ─── Runs ───────────────────────────────────────────────────────────────────

const runTransitionsTotal = new Counter({
  name: 'lumey_run_transitions_total',
  help: 'Run lifecycle transitions, labeled by the state entered.',
  labelNames: ['to'] as const,
  registers: [metricsRegistry],
});

const runDurationSeconds = new Histogram({
  name: 'lumey_run_duration_seconds',
  help: 'Wall-clock run duration (startedAt → terminal), by terminal status.',
  labelNames: ['status'] as const,
  buckets: [1, 5, 15, 30, 60, 120, 300, 600, 1800, 3600, 7200],
  registers: [metricsRegistry],
});

const runQueueWaitSeconds = new Histogram({
  name: 'lumey_run_queue_wait_seconds',
  help: 'Time a run spent queued before first entering RUNNING.',
  buckets: [0.1, 0.5, 1, 5, 15, 60, 300, 900, 3600],
  registers: [metricsRegistry],
});

/**
 * One choke-point recorder for every lifecycle transition. Called from
 * agentRun.service.transitionRun with the pre-transition row + the new state.
 */
export function recordRunTransition(
  run: { status: string; createdAt?: Date | null; startedAt?: Date | null },
  to: string,
  now: Date,
  isTerminalState: boolean,
): void {
  // Defensive throughout: observability must never crash the platform, and
  // unit tests mock partial rows. Missing timestamps skip the observation.
  runTransitionsTotal.inc({ to });
  if (to === 'RUNNING' && !run.startedAt && run.createdAt) {
    // First entry into RUNNING = the queue wait (created → picked up).
    runQueueWaitSeconds.observe((now.getTime() - run.createdAt.getTime()) / 1000);
  }
  if (isTerminalState && run.startedAt) {
    runDurationSeconds.observe({ status: to }, (now.getTime() - run.startedAt.getTime()) / 1000);
  }
}

// ─── Model requests ─────────────────────────────────────────────────────────

const modelRequestsTotal = new Counter({
  name: 'lumey_model_requests_total',
  help: 'Model inference requests by provider kind and outcome.',
  labelNames: ['provider_kind', 'outcome'] as const, // outcome: ok | error
  registers: [metricsRegistry],
});

const modelRequestDurationSeconds = new Histogram({
  name: 'lumey_model_request_duration_seconds',
  help: 'Model inference request latency by provider kind.',
  labelNames: ['provider_kind'] as const,
  buckets: [0.25, 0.5, 1, 2, 5, 10, 30, 60, 120, 300],
  registers: [metricsRegistry],
});

const modelTokensTotal = new Counter({
  name: 'lumey_model_tokens_total',
  help: 'Tokens consumed/produced by provider kind and direction.',
  labelNames: ['provider_kind', 'direction'] as const, // direction: input | output
  registers: [metricsRegistry],
});

export function recordModelRequest(input: {
  providerKind: string; // LOCAL | SELF_HOSTED | FRONTIER | unknown
  outcome: 'ok' | 'error';
  durationSeconds: number;
  inputTokens?: number;
  outputTokens?: number;
}): void {
  const provider_kind = input.providerKind || 'unknown';
  modelRequestsTotal.inc({ provider_kind, outcome: input.outcome });
  modelRequestDurationSeconds.observe({ provider_kind }, input.durationSeconds);
  if (input.inputTokens) modelTokensTotal.inc({ provider_kind, direction: 'input' }, input.inputTokens);
  if (input.outputTokens) modelTokensTotal.inc({ provider_kind, direction: 'output' }, input.outputTokens);
}

// ─── Tools & sandbox ────────────────────────────────────────────────────────

const toolCallsTotal = new Counter({
  name: 'lumey_tool_calls_total',
  help: 'Agent tool invocations by tool name (fixed registry) and outcome.',
  labelNames: ['tool', 'outcome'] as const, // outcome: ok | error
  registers: [metricsRegistry],
});

export function recordToolCall(tool: string, outcome: 'ok' | 'error'): void {
  toolCallsTotal.inc({ tool, outcome });
}

const sandboxCommandsTotal = new Counter({
  name: 'lumey_sandbox_commands_total',
  help: 'Sandbox command executions by outcome.',
  labelNames: ['outcome'] as const, // ok | error
  registers: [metricsRegistry],
});

export function recordSandboxCommand(outcome: 'ok' | 'error'): void {
  sandboxCommandsTotal.inc({ outcome });
}

const honeypotFindingsTotal = new Counter({
  name: 'lumey_honeypot_findings_total',
  help: 'Agent honeypot findings by rule and severity (at most one per rule per run).',
  labelNames: ['rule', 'severity'] as const, // severity: critical | warning
  registers: [metricsRegistry],
});

export function recordHoneypotFinding(rule: string, severity: 'critical' | 'warning'): void {
  honeypotFindingsTotal.inc({ rule, severity });
}

const outputFindingsTotal = new Counter({
  name: 'lumey_agent_output_findings_total',
  help: 'Tool results in which a secret was hidden or a likely prompt injection was seen, by kind.',
  labelNames: ['kind'] as const, // secret | injection
  registers: [metricsRegistry],
});

// Start both at 0, or an alert on the increase misses the first finding.
for (const kind of ['secret', 'injection']) outputFindingsTotal.inc({ kind }, 0);

export function recordOutputFinding(kind: 'secret' | 'injection'): void {
  outputFindingsTotal.inc({ kind });
}

// ─── Dispatch guardrails ────────────────────────────────────────────────────

const dispatchRefusedTotal = new Counter({
  name: 'lumey_dispatch_refused_total',
  help: 'Agent run dispatches refused by a server-side guardrail, by reason.',
  // reason: not_ready (no acceptance criterion) | agent_disabled (kill-switch) |
  //         not_agent (target user is not an AGENT).
  labelNames: ['reason'] as const,
  registers: [metricsRegistry],
});

/**
 * A manual "Run with agent" (or scheduled dispatch) that a guardrail refused
 * before a run was created. `not_ready` is the signal operators care about most
 * — how often agents are being pointed at under-specified work — so the readiness
 * gate is observable, not silent.
 */
export function recordDispatchRefused(reason: 'not_ready' | 'agent_disabled' | 'not_agent' | 'not_autonomous' | 'daily_limit'): void {
  dispatchRefusedTotal.inc({ reason });
}

// ─── Human-in-the-loop ──────────────────────────────────────────────────────

const hitlWaitSeconds = new Histogram({
  name: 'lumey_hitl_wait_seconds',
  help: 'How long a run waited on a human, by request kind.',
  labelNames: ['kind'] as const, // approval | clarification
  buckets: [10, 60, 300, 900, 1800, 3600, 14_400, 86_400],
  registers: [metricsRegistry],
});

export function recordHitlWait(kind: 'approval' | 'clarification', requestedAt: Date | null | undefined, decidedAt: Date): void {
  if (!requestedAt) return; // defensive — never let observability throw
  hitlWaitSeconds.observe({ kind }, Math.max(0, (decidedAt.getTime() - requestedAt.getTime()) / 1000));
}

// ─── SDLC / governance ──────────────────────────────────────────────────────

const prsOpenedTotal = new Counter({
  name: 'lumey_prs_opened_total',
  help: 'Pull requests opened by agent runs.',
  registers: [metricsRegistry],
});
export function recordPrOpened(): void {
  prsOpenedTotal.inc();
}

const receiptsIssuedTotal = new Counter({
  name: 'lumey_receipts_issued_total',
  help: 'Tamper-evident run receipts issued.',
  registers: [metricsRegistry],
});
export function recordReceiptIssued(): void {
  receiptsIssuedTotal.inc();
}

// Gateway routing (PR6+): decisions by source and fallbacks by reason — both
// CLOSED ENUMS, never ids (the full explain trail lives in ModelRequestLog;
// these are the alertable aggregates).
const routeDecisionsTotal = new Counter({
  name: 'lumey_gateway_route_decisions_total',
  help: 'Model route resolutions by decision source.',
  labelNames: ['source'] as const,
  registers: [metricsRegistry],
});
const gatewayFallbacksTotal = new Counter({
  name: 'lumey_gateway_fallbacks_total',
  help: 'Route resolutions that fell away from their first choice, by reason.',
  labelNames: ['reason'] as const,
  registers: [metricsRegistry],
});
const budgetBlocksTotal = new Counter({
  name: 'lumey_budget_blocks_total',
  help: 'Model requests refused because a frontier budget ceiling bound.',
  registers: [metricsRegistry],
});

const ROUTE_SOURCES = new Set(['route-policy', 'agent-policy', 'default', 'fallback']);
const FALLBACK_REASONS = new Set(['unreachable', 'budget-exceeded', 'unconfigured']);

/** One route resolution: which source decided, and (if any) why it fell. */
export function recordRouteDecision(source: string, fallbackReason?: string | null): void {
  try {
    routeDecisionsTotal.inc({ source: ROUTE_SOURCES.has(source) ? source : 'default' });
    if (fallbackReason) {
      gatewayFallbacksTotal.inc({ reason: FALLBACK_REASONS.has(fallbackReason) ? fallbackReason : 'unreachable' });
    }
  } catch { /* observability never throws into the platform */ }
}

/** A request the budget gate refused before any tokens were spent. */
export function recordBudgetBlock(): void {
  try { budgetBlocksTotal.inc(); } catch { /* never throws */ }
}

// ─── Provider governance (capacity + backpressure + circuit breaker) ─────────
// Provider kind is a CLOSED ENUM, so these are safe metric labels. Per-PROJECT
// concurrency is intentionally NOT a metric (project id is unbounded
// cardinality) — it is exposed through the concurrency snapshot API instead.

const providerInflight = new Gauge({
  name: 'lumey_provider_inflight_requests',
  help: 'In-flight model requests currently occupying a provider concurrency slot.',
  labelNames: ['provider_kind'] as const,
  registers: [metricsRegistry],
});
const providerAdmissionBlocksTotal = new Counter({
  name: 'lumey_provider_admission_blocks_total',
  help: 'Model requests refused admission to a provider, by reason.',
  labelNames: ['provider_kind', 'reason'] as const, // reason: at_capacity | circuit_open
  registers: [metricsRegistry],
});
const providerCircuitOpen = new Gauge({
  name: 'lumey_provider_circuit_open',
  help: 'Provider circuit-breaker state (1 = open / shedding, 0 = closed).',
  labelNames: ['provider_kind'] as const,
  registers: [metricsRegistry],
});

/** A request took (delta=+1) or released (delta=-1) a provider concurrency slot. */
export function recordProviderInflight(providerKind: string, delta: 1 | -1): void {
  try { providerInflight.inc({ provider_kind: providerKind || 'unknown' }, delta); } catch { /* never throws */ }
}
/** A request was refused admission to a provider (backpressure or open circuit). */
export function recordProviderAdmissionBlock(providerKind: string, reason: 'at_capacity' | 'circuit_open'): void {
  try { providerAdmissionBlocksTotal.inc({ provider_kind: providerKind || 'unknown', reason }); } catch { /* never throws */ }
}
/** The circuit breaker for a provider opened (true) or closed (false). */
export function recordProviderCircuit(providerKind: string, open: boolean): void {
  try { providerCircuitOpen.set({ provider_kind: providerKind || 'unknown' }, open ? 1 : 0); } catch { /* never throws */ }
}

/** The scrape payload (Prometheus text exposition format). */
export function renderMetrics(): Promise<string> {
  return metricsRegistry.metrics();
}

export const metricsContentType = metricsRegistry.contentType;

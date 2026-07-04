import { describe, it, expect } from 'vitest';
import {
  metricsRegistry,
  recordRunTransition,
  recordModelRequest,
  recordToolCall,
  recordSandboxCommand,
  recordHitlWait,
  recordPrOpened,
  recordReceiptIssued,
  renderMetrics,
} from './metrics';

async function scrape(): Promise<string> {
  return renderMetrics();
}

describe('observability metrics (PR3)', () => {
  it('records the full run lifecycle: transition count, queue wait, terminal duration', async () => {
    const created = new Date('2026-07-04T10:00:00Z');
    const started = new Date('2026-07-04T10:00:30Z'); // 30s queue wait
    const ended = new Date('2026-07-04T10:05:30Z');   // 300s duration

    recordRunTransition({ status: 'QUEUED', createdAt: created, startedAt: null }, 'RUNNING', started, false);
    recordRunTransition({ status: 'RUNNING', createdAt: created, startedAt: started }, 'SUCCEEDED', ended, true);

    const text = await scrape();
    expect(text).toMatch(/lumey_run_transitions_total\{to="RUNNING"\} 1/);
    expect(text).toMatch(/lumey_run_transitions_total\{to="SUCCEEDED"\} 1/);
    // 30s queue wait falls in the le="60" bucket but not le="15".
    expect(text).toMatch(/lumey_run_queue_wait_seconds_bucket\{le="60"\} 1/);
    expect(text).toMatch(/lumey_run_queue_wait_seconds_bucket\{le="15"\} 0/);
    // 300s duration recorded against the terminal status label.
    expect(text).toMatch(/lumey_run_duration_seconds_sum\{status="SUCCEEDED"\} 300/);
  });

  it('does NOT record a second queue wait when a PAUSED run re-enters RUNNING', async () => {
    const before = await scrape();
    const countBefore = before.match(/lumey_run_queue_wait_seconds_count (\d+)/)?.[1];
    recordRunTransition(
      { status: 'PAUSED', createdAt: new Date(), startedAt: new Date() }, // startedAt set → not first entry
      'RUNNING',
      new Date(),
      false,
    );
    const after = await scrape();
    expect(after.match(/lumey_run_queue_wait_seconds_count (\d+)/)?.[1]).toBe(countBefore);
  });

  it('records model requests with provider kind, latency, and token directions', async () => {
    recordModelRequest({ providerKind: 'LOCAL', outcome: 'ok', durationSeconds: 1.5, inputTokens: 100, outputTokens: 40 });
    recordModelRequest({ providerKind: 'FRONTIER', outcome: 'error', durationSeconds: 0.2 });
    recordModelRequest({ providerKind: '', outcome: 'ok', durationSeconds: 0.1 }); // unknown fallback

    const text = await scrape();
    expect(text).toMatch(/lumey_model_requests_total\{provider_kind="LOCAL",outcome="ok"\} 1/);
    expect(text).toMatch(/lumey_model_requests_total\{provider_kind="FRONTIER",outcome="error"\} 1/);
    expect(text).toMatch(/lumey_model_requests_total\{provider_kind="unknown",outcome="ok"\} 1/);
    expect(text).toMatch(/lumey_model_tokens_total\{provider_kind="LOCAL",direction="input"\} 100/);
    expect(text).toMatch(/lumey_model_tokens_total\{provider_kind="LOCAL",direction="output"\} 40/);
  });

  it('records tool calls, sandbox commands, HITL waits, PRs, and receipts', async () => {
    recordToolCall('run_tests', 'ok');
    recordToolCall('open_pr', 'error');
    recordSandboxCommand('ok');
    recordSandboxCommand('error');
    recordHitlWait('approval', new Date('2026-07-04T10:00:00Z'), new Date('2026-07-04T10:10:00Z')); // 600s
    recordPrOpened();
    recordReceiptIssued();

    const text = await scrape();
    expect(text).toMatch(/lumey_tool_calls_total\{tool="run_tests",outcome="ok"\} 1/);
    expect(text).toMatch(/lumey_tool_calls_total\{tool="open_pr",outcome="error"\} 1/);
    expect(text).toMatch(/lumey_sandbox_commands_total\{outcome="error"\} 1/);
    expect(text).toMatch(/lumey_hitl_wait_seconds_sum\{kind="approval"\} 600/);
    expect(text).toMatch(/lumey_prs_opened_total 1/);
    expect(text).toMatch(/lumey_receipts_issued_total 1/);
  });

  it('exposes process default metrics under the lumey_ prefix', async () => {
    const text = await scrape();
    expect(text).toContain('lumey_process_cpu_user_seconds_total');
  });

  it('keeps metric label sets closed — no id-like labels exist on any series', async () => {
    const text = await scrape();
    // The cardinality contract: every label key across every lumey_ series
    // must be from the closed allowlist. A uuid or email in a label name/value
    // would be a regression.
    const labelKeys = new Set([...text.matchAll(/\{([^}]+)\}/g)].flatMap((m) => m[1].split(',').map((kv) => kv.split('=')[0])));
    const allowed = new Set(['to', 'status', 'provider_kind', 'outcome', 'direction', 'tool', 'kind', 'le', 'quantile', 'space', 'type', 'version', 'major', 'minor', 'patch']);
    for (const key of labelKeys) {
      expect(allowed.has(key), `unexpected metric label: ${key}`).toBe(true);
    }
    expect(metricsRegistry).toBeDefined();
  });
});

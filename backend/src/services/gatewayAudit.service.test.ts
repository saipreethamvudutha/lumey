import '../test/prismaMock';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import { logModelRequest, listModelRequests, getGatewaySummary } from './gatewayAudit.service';

beforeEach(() => vi.clearAllMocks());

describe('logModelRequest', () => {
  it('persists the full record fire-and-forget', async () => {
    prismaMock.modelRequestLog.create.mockResolvedValue({} as never);
    logModelRequest({
      organizationId: 'org1', runId: 'r1', providerKind: 'FRONTIER', model: 'gpt-4o-mini',
      outcome: 'ok', routeDecision: { source: 'route-policy', reason: 'policy x' },
      latencyMs: 900, inputTokens: 100, outputTokens: 50, estimatedCostUsdMicros: 45,
    });
    await new Promise((r) => setImmediate(r));
    expect(prismaMock.modelRequestLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ organizationId: 'org1', providerKind: 'FRONTIER', outcome: 'ok', estimatedCostUsdMicros: 45 }),
    });
  });

  it('never throws when the write fails', async () => {
    prismaMock.modelRequestLog.create.mockRejectedValue(new Error('db down') as never);
    expect(() => logModelRequest({
      organizationId: 'org1', providerKind: 'LOCAL', model: 'm', outcome: 'error',
      routeDecision: { source: 'default', reason: 'x' },
    })).not.toThrow();
    await new Promise((r) => setImmediate(r)); // rejection is swallowed + logged
  });
});

describe('listModelRequests', () => {
  it('clamps the window and limit', async () => {
    prismaMock.modelRequestLog.findMany.mockResolvedValue([] as never);
    await listModelRequests('org1', { days: 500, limit: 9999 });
    const arg = prismaMock.modelRequestLog.findMany.mock.calls[0][0] as { take: number };
    expect(arg.take).toBe(200);
  });
});

describe('getGatewaySummary', () => {
  it('rolls up totals, per-kind, per-model, fallbacks, and daily cost', async () => {
    const day = new Date('2026-07-04T10:00:00Z');
    prismaMock.modelRequestLog.findMany.mockResolvedValue([
      { providerKind: 'LOCAL', model: 'qwen', outcome: 'ok', latencyMs: 100, inputTokens: 10, outputTokens: 5, estimatedCostUsdMicros: 0, routeDecision: {}, createdAt: day },
      { providerKind: 'LOCAL', model: 'qwen', outcome: 'error', latencyMs: 300, inputTokens: 0, outputTokens: 0, estimatedCostUsdMicros: 0, routeDecision: {}, createdAt: day },
      { providerKind: 'FRONTIER', model: 'gpt-4o-mini', outcome: 'ok', latencyMs: 900, inputTokens: 100, outputTokens: 50, estimatedCostUsdMicros: 45, routeDecision: { fallback: { from: 'LOCAL', to: 'FRONTIER' } }, createdAt: day },
      { providerKind: 'FRONTIER', model: 'mystery', outcome: 'ok', latencyMs: 800, inputTokens: 10, outputTokens: 10, estimatedCostUsdMicros: null, routeDecision: {}, createdAt: day },
    ] as never);

    const s = await getGatewaySummary('org1', 30);

    expect(s.total).toMatchObject({ requests: 4, errors: 1, fallbacks: 1, costUsdMicros: 45, unpricedRequests: 1 });
    const local = s.byKind.find((k) => k.kind === 'LOCAL')!;
    expect(local).toMatchObject({ requests: 2, errors: 1, costUsdMicros: 0 });
    const frontier = s.byKind.find((k) => k.kind === 'FRONTIER')!;
    expect(frontier).toMatchObject({ requests: 2, costUsdMicros: 45, unpricedRequests: 1, fallbacks: 1 });
    expect(s.byModel.map((m) => m.model)).toContain('gpt-4o-mini');
    expect(s.dailyCost).toEqual([{ date: '2026-07-04', usdMicros: 45 }]);
    expect(s.total.latencyP50Ms).toBe(300); // nearest-rank over [100,300,800,900]
  });
});

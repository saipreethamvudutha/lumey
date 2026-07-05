import '../test/prismaMock';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import { checkFrontierBudget, monthStartUtc } from './gatewayBudget.service';

function policyWithBudget(budgetRules: Record<string, unknown>) {
  return { budgetRules };
}

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.modelRoutePolicy.findMany.mockResolvedValue([] as never);
  prismaMock.modelRequestLog.aggregate.mockResolvedValue({ _sum: { estimatedCostUsdMicros: 0 } } as never);
  prismaMock.agentRun.findMany.mockResolvedValue([] as never);
});

describe('monthStartUtc', () => {
  it('is the first instant of the calendar month, UTC', () => {
    expect(monthStartUtc(new Date('2026-07-05T23:59:59Z')).toISOString()).toBe('2026-07-01T00:00:00.000Z');
  });
});

describe('checkFrontierBudget', () => {
  it('no budget rules anywhere → open', async () => {
    prismaMock.modelRoutePolicy.findMany.mockResolvedValue([policyWithBudget({})] as never);
    const status = await checkFrontierBudget('org1');
    expect(status.allowed).toBe(true);
    expect(status.orgLimitUsdMicros).toBeNull();
    // No limits → no spend queries at all.
    expect(prismaMock.modelRequestLog.aggregate).not.toHaveBeenCalled();
  });

  it('blocks when org month-to-date frontier spend meets the limit', async () => {
    prismaMock.modelRoutePolicy.findMany.mockResolvedValue([policyWithBudget({ monthlyUsdMicros: 1_000_000 })] as never);
    prismaMock.modelRequestLog.aggregate.mockResolvedValue({ _sum: { estimatedCostUsdMicros: 1_000_000 } } as never);
    const status = await checkFrontierBudget('org1');
    expect(status.allowed).toBe(false);
    expect(status.reason).toContain('org frontier budget exhausted');
    expect(status.orgSpendUsdMicros).toBe(1_000_000);
  });

  it('most restrictive limit wins across policies', async () => {
    prismaMock.modelRoutePolicy.findMany.mockResolvedValue([
      policyWithBudget({ monthlyUsdMicros: 5_000_000 }),
      policyWithBudget({ monthlyUsdMicros: 2_000_000 }),
    ] as never);
    prismaMock.modelRequestLog.aggregate.mockResolvedValue({ _sum: { estimatedCostUsdMicros: 3_000_000 } } as never);
    const status = await checkFrontierBudget('org1');
    expect(status.allowed).toBe(false); // 3M ≥ the binding 2M
    expect(status.orgLimitUsdMicros).toBe(2_000_000);
  });

  it("per-agent limit binds via the MONTH'S requests — even from runs created last month", async () => {
    prismaMock.modelRoutePolicy.findMany.mockResolvedValue([
      policyWithBudget({ perAgentMonthlyUsdMicros: 500_000 }),
    ] as never);
    // This month's frontier log rows: r1 belongs to the agent (created LAST
    // month — must still count), r-other belongs to someone else.
    prismaMock.modelRequestLog.findMany.mockResolvedValue([
      { runId: 'r1', estimatedCostUsdMicros: 600_000 },
      { runId: 'r-other', estimatedCostUsdMicros: 250_000 },
    ] as never);
    prismaMock.agentRun.findMany.mockResolvedValue([{ id: 'r1' }] as never);

    const blocked = await checkFrontierBudget('org1', 'agent-1');
    expect(blocked.allowed).toBe(false);
    expect(blocked.agentSpendUsdMicros).toBe(600_000); // r-other excluded
    expect(blocked.reason).toContain('agent frontier budget exhausted');

    // Without an agentId, a per-agent-only budget doesn't block org traffic.
    expect((await checkFrontierBudget('org1')).allowed).toBe(true);
  });

  it('under-limit spend passes with the status reported', async () => {
    prismaMock.modelRoutePolicy.findMany.mockResolvedValue([policyWithBudget({ monthlyUsdMicros: 1_000_000 })] as never);
    prismaMock.modelRequestLog.aggregate.mockResolvedValue({ _sum: { estimatedCostUsdMicros: 400_000 } } as never);
    const status = await checkFrontierBudget('org1');
    expect(status).toMatchObject({ allowed: true, orgSpendUsdMicros: 400_000, orgLimitUsdMicros: 1_000_000 });
  });

  it('a broken budget read allows the request (never bricks the fleet)', async () => {
    prismaMock.modelRoutePolicy.findMany.mockRejectedValue(new Error('db down') as never);
    expect((await checkFrontierBudget('org1')).allowed).toBe(true);
  });
});

import './../test/prismaMock';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import { UserRole } from '@prisma/client';
import { getObservabilitySummary, percentile } from './observability.service';

const { checkPermissionSpy } = vi.hoisted(() => ({ checkPermissionSpy: vi.fn() }));
vi.mock('./rbac.service', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  checkPermission: checkPermissionSpy,
}));

const VIEWER = { id: 'admin', role: UserRole.SUPER_ADMIN, canViewAgents: true, organizationId: 'org-1' };

function run(over: Record<string, unknown> = {}) {
  return {
    status: 'SUCCEEDED',
    createdAt: new Date('2026-07-04T10:00:00Z'),
    startedAt: new Date('2026-07-04T10:00:10Z'), // 10s queue wait
    endedAt: new Date('2026-07-04T10:02:10Z'),   // 120s duration
    model: 'claude-opus-4-8',
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  checkPermissionSpy.mockResolvedValue(true);
  prismaMock.runApprovalRequest.count.mockResolvedValue(2 as never);
  prismaMock.runClarificationRequest.count.mockResolvedValue(1 as never);
});

describe('percentile (nearest-rank)', () => {
  it('handles empty, single, median and p95', () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([7], 50)).toBe(7);
    expect(percentile([1, 2, 3, 4], 50)).toBe(2);
    expect(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 95)).toBe(95);
  });
});

describe('getObservabilitySummary', () => {
  it('returns an empty summary for a viewer who cannot see the fleet (no DB reads)', async () => {
    const s = await getObservabilitySummary({ id: 'u', role: UserRole.ENGINEER, canViewAgents: false });
    expect(s.runs.total).toBe(0);
    expect(s.runs.successRate).toBeNull();
    expect(prismaMock.agentRun.findMany).not.toHaveBeenCalled();
  });

  it('computes the KPI row: success rate, median/p95 duration, queue wait, tokens, HITL backlog', async () => {
    prismaMock.agentRun.findMany.mockResolvedValue([
      run(), // succeeded, 120s
      run({ endedAt: new Date('2026-07-04T10:01:10Z') }), // succeeded, 60s
      run({ status: 'FAILED', endedAt: new Date('2026-07-04T10:00:40Z') }), // failed, 30s
      run({ status: 'CANCELLED' }), // cancelled — excluded from success rate
      run({ status: 'RUNNING', endedAt: null }), // active
    ] as never);

    const s = await getObservabilitySummary(VIEWER, 7);

    expect(s.runs).toMatchObject({ total: 5, active: 1, succeeded: 2, failed: 1, cancelled: 1 });
    expect(s.runs.successRate).toBeCloseTo(2 / 3); // succeeded / (succeeded+failed)
    expect(s.duration.medianSeconds).toBe(60);     // [120,60,30,120] sorted → nearest-rank p50 = 60
    expect(s.queueWait.medianSeconds).toBe(10);    // all waited 10s
    expect(s.tokens).toEqual({ input: 500, output: 250, total: 750 });
    expect(s.hitl).toEqual({ pendingApprovals: 2, pendingClarifications: 1 });
  });

  it('rolls up per-model health with a null-model bucket and failure counts', async () => {
    prismaMock.agentRun.findMany.mockResolvedValue([
      run(),
      run({ status: 'FAILED', model: 'qwen2.5-coder:14b', endedAt: new Date('2026-07-04T10:00:40Z') }),
      run({ model: null }),
    ] as never);

    const s = await getObservabilitySummary(VIEWER);

    const models = Object.fromEntries(s.byModel.map((m) => [m.model, m]));
    expect(models['claude-opus-4-8']).toMatchObject({ runs: 1, failed: 0, medianSeconds: 120 });
    expect(models['qwen2.5-coder:14b']).toMatchObject({ runs: 1, failed: 1, medianSeconds: 30 });
    expect(models['unspecified']).toMatchObject({ runs: 1 });
  });

  it('clamps the window and scopes the query to it', async () => {
    prismaMock.agentRun.findMany.mockResolvedValue([] as never);
    const s = await getObservabilitySummary(VIEWER, 9999);
    expect(s.windowDays).toBe(90);
    expect(prismaMock.agentRun.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ createdAt: expect.anything() }) }),
    );
  });

  it('success rate is null when nothing has finished (no divide-by-zero lies)', async () => {
    prismaMock.agentRun.findMany.mockResolvedValue([run({ status: 'RUNNING', endedAt: null })] as never);
    const s = await getObservabilitySummary(VIEWER);
    expect(s.runs.successRate).toBeNull();
  });
});

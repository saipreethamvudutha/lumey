import '../../../../test/prismaMock';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prismaMock } from '../../../../test/prismaMock';
import { matchesRules, resolveRoute, routeContextForRun, type RouteRequestContext } from './routingPolicy';

const { probeSpy } = vi.hoisted(() => ({ probeSpy: vi.fn() }));
vi.mock('./modelHealth', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  probeProviderCached: probeSpy,
}));

// LOCAL + FRONTIER configured; SELF_HOSTED not.
const ENV = {
  LUMEY_LOCAL_MODEL: 'qwen2.5-coder:14b',
  LUMEY_FRONTIER_MODEL: 'gpt-4o-mini',
  LUMEY_FRONTIER_URL: 'https://gw.example/v1',
  LUMEY_FRONTIER_API_KEY: 'k',
} as NodeJS.ProcessEnv;

const CTX: RouteRequestContext = {
  organizationId: 'org1', runId: 'r1', agentId: 'a1', projectId: 'p1',
  taskType: 'BUG', priority: 'P1', labels: ['risk:high'], preferredModel: null,
};

function policyRow(over: Record<string, unknown> = {}) {
  return {
    id: 'pol1', organizationId: 'org1', name: 'frontier-for-risky', enabled: true,
    matchRules: { labels: ['risk:high'] },
    orderedTargets: [{ kind: 'FRONTIER' }],
    fallbackRules: {},
    budgetRules: {},
    createdAt: new Date(), updatedAt: new Date(),
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  probeSpy.mockResolvedValue({ status: 'healthy' });
  prismaMock.modelRoutePolicy.findMany.mockResolvedValue([] as never);
});

describe('matchesRules', () => {
  it('ANDs the present fields; labels match on ANY overlap', () => {
    expect(matchesRules({}, CTX)).toBe(true); // match-all
    expect(matchesRules({ taskType: 'BUG', priority: 'P1' }, CTX)).toBe(true);
    expect(matchesRules({ taskType: 'FEATURE' }, CTX)).toBe(false);
    expect(matchesRules({ labels: ['privacy:restricted', 'risk:high'] }, CTX)).toBe(true);
    expect(matchesRules({ labels: ['privacy:restricted'] }, CTX)).toBe(false);
    expect(matchesRules({ taskType: 'BUG', labels: ['nope'] }, CTX)).toBe(false);
  });
});

describe('resolveRoute — policy path', () => {
  it('routes via the first matching policy with a full explain trail', async () => {
    prismaMock.modelRoutePolicy.findMany.mockResolvedValue([policyRow()] as never);
    const route = await resolveRoute(CTX, ENV);
    expect(route.kind).toBe('FRONTIER');
    expect(route.model).toBe('gpt-4o-mini');
    expect(route.decision).toMatchObject({
      source: 'route-policy',
      policyId: 'pol1',
      policyName: 'frontier-for-risky',
    });
    expect(route.decision.reason).toContain('frontier-for-risky');
    expect(route.decision.reason).toContain('labels=risk:high');
  });

  it('skips unconfigured targets and records them in the trail', async () => {
    prismaMock.modelRoutePolicy.findMany.mockResolvedValue([
      policyRow({ orderedTargets: [{ kind: 'SELF_HOSTED' }, { kind: 'LOCAL' }] }),
    ] as never);
    const route = await resolveRoute(CTX, ENV);
    expect(route.kind).toBe('LOCAL');
    expect(route.decision.candidatesTried).toEqual(['SELF_HOSTED:unconfigured']);
  });

  it('falls through an unreachable target and records the fallback edge', async () => {
    probeSpy.mockImplementation(async (kind: string) =>
      kind === 'FRONTIER' ? { status: 'unreachable' } : { status: 'healthy' });
    prismaMock.modelRoutePolicy.findMany.mockResolvedValue([
      policyRow({ orderedTargets: [{ kind: 'FRONTIER' }, { kind: 'LOCAL' }] }),
    ] as never);
    const route = await resolveRoute(CTX, ENV);
    expect(route.kind).toBe('LOCAL');
    expect(route.decision.fallback).toMatchObject({ from: 'FRONTIER', to: 'LOCAL' });
    expect(route.decision.candidatesTried).toContain('FRONTIER:unreachable');
  });

  it("'stay' fallback rule skips probing entirely", async () => {
    probeSpy.mockResolvedValue({ status: 'unreachable' });
    prismaMock.modelRoutePolicy.findMany.mockResolvedValue([
      policyRow({ orderedTargets: [{ kind: 'FRONTIER' }], fallbackRules: { onUnreachable: 'stay' } }),
    ] as never);
    const route = await resolveRoute(CTX, ENV);
    expect(route.kind).toBe('FRONTIER');
    expect(probeSpy).not.toHaveBeenCalled();
  });

  it('a target pinning a model overrides the tier default', async () => {
    prismaMock.modelRoutePolicy.findMany.mockResolvedValue([
      policyRow({ orderedTargets: [{ kind: 'FRONTIER', model: 'gpt-4o' }] }),
    ] as never);
    expect((await resolveRoute(CTX, ENV)).model).toBe('gpt-4o');
  });

  it('a policy whose targets are ALL unconfigured falls back to default routing', async () => {
    prismaMock.modelRoutePolicy.findMany.mockResolvedValue([
      policyRow({ orderedTargets: [{ kind: 'SELF_HOSTED' }] }),
    ] as never);
    const route = await resolveRoute(CTX, ENV);
    expect(route.kind).toBe('LOCAL'); // sovereign-first default
    expect(route.decision.source).toBe('default');
  });

  it('non-matching policies are passed over', async () => {
    prismaMock.modelRoutePolicy.findMany.mockResolvedValue([
      policyRow({ matchRules: { taskType: 'FEATURE' } }),
    ] as never);
    expect((await resolveRoute(CTX, ENV)).decision.source).toBe('default');
  });
});

describe('resolveRoute — strict routing (no silent fallback)', () => {
  it('strict + all targets unconfigured → throws instead of dropping to default routing', async () => {
    // Non-strict, this exact policy falls back to LOCAL (see the test above).
    // Strict must NOT silently switch providers — it fails loudly.
    prismaMock.modelRoutePolicy.findMany.mockResolvedValue([
      policyRow({ orderedTargets: [{ kind: 'SELF_HOSTED' }], fallbackRules: { strict: true } }),
    ] as never);
    await expect(resolveRoute(CTX, ENV)).rejects.toMatchObject({ code: 'ROUTE_STRICT_NO_TARGET' });
  });

  it('strict still uses its OWN declared tier when merely unreachable (no provider switch)', async () => {
    // FRONTIER is configured but the probe says it's down. Strict keeps it on
    // FRONTIER "anyway" (same tier) so the run fails with a clear model error,
    // rather than switching to LOCAL.
    probeSpy.mockResolvedValue({ status: 'unreachable' });
    prismaMock.modelRoutePolicy.findMany.mockResolvedValue([
      policyRow({ orderedTargets: [{ kind: 'FRONTIER' }], fallbackRules: { strict: true } }),
    ] as never);
    const route = await resolveRoute(CTX, ENV);
    expect(route.kind).toBe('FRONTIER'); // did not escape to LOCAL
  });

  it('strict still falls through the policy\'s OWN ordered targets (explicit, not silent)', async () => {
    // Operator listed FRONTIER then LOCAL. FRONTIER down → falling to LOCAL is
    // allowed under strict because both are in THIS policy's orderedTargets.
    probeSpy.mockImplementation(async (kind: string) => ({ status: kind === 'FRONTIER' ? 'unreachable' : 'healthy' }));
    prismaMock.modelRoutePolicy.findMany.mockResolvedValue([
      policyRow({ orderedTargets: [{ kind: 'FRONTIER' }, { kind: 'LOCAL' }], fallbackRules: { strict: true } }),
    ] as never);
    const route = await resolveRoute(CTX, ENV);
    expect(route.kind).toBe('LOCAL');
    expect(route.decision.fallback).toMatchObject({ from: 'FRONTIER', to: 'LOCAL' });
  });

  it('non-strict (default) preserves the silent fall-to-default behavior', async () => {
    prismaMock.modelRoutePolicy.findMany.mockResolvedValue([
      policyRow({ orderedTargets: [{ kind: 'SELF_HOSTED' }], fallbackRules: {} }),
    ] as never);
    const route = await resolveRoute(CTX, ENV);
    expect(route.kind).toBe('LOCAL'); // fell back to default routing
    expect(route.decision.source).toBe('default');
  });
});

describe('resolveRoute — default path', () => {
  it('no policy → sovereign-first default with an explain string', async () => {
    const route = await resolveRoute(CTX, ENV);
    expect(route.kind).toBe('LOCAL');
    expect(route.decision).toMatchObject({ source: 'default' });
  });

  it('agent preferred model wins when its tier is configured', async () => {
    const route = await resolveRoute({ ...CTX, preferredModel: 'gpt-4o-mini' }, ENV);
    expect(route.kind).toBe('FRONTIER');
    expect(route.decision.source).toBe('agent-policy');
  });

  it('records the env-fallback edge when the primary tier is down', async () => {
    probeSpy.mockImplementation(async (kind: string) =>
      kind === 'LOCAL' ? { status: 'unreachable' } : { status: 'healthy' });
    const route = await resolveRoute(CTX, { ...ENV, LUMEY_MODEL_FALLBACK: 'true' });
    expect(route.kind).toBe('FRONTIER');
    expect(route.decision.source).toBe('fallback');
    expect(route.decision.fallback).toMatchObject({ from: 'LOCAL', to: 'FRONTIER' });
  });

  it('policy read failure never blocks routing', async () => {
    prismaMock.modelRoutePolicy.findMany.mockRejectedValue(new Error('db down') as never);
    expect((await resolveRoute(CTX, ENV)).kind).toBe('LOCAL');
  });

  it('throws only when nothing is configured at all', async () => {
    await expect(resolveRoute(CTX, {} as NodeJS.ProcessEnv)).rejects.toThrow(/no model provider configured/);
  });
});

describe('resolveRoute — two projects, two backends, simultaneously', () => {
  // The headline enterprise scenario: Project A is pinned STRICTLY to a
  // self-hosted backend (must never silently leave it), while Project B prefers
  // frontier with a local fallback. Both policies live at once, matched by
  // projectId — one env, two independent routing outcomes.
  const ENV3 = {
    LUMEY_LOCAL_MODEL: 'qwen2.5-coder:14b',
    LUMEY_SELFHOSTED_MODEL: 'llama-3.1-70b',
    LUMEY_SELFHOSTED_URL: 'http://vllm.internal:8000/v1',
    LUMEY_FRONTIER_MODEL: 'gpt-4o-mini',
    LUMEY_FRONTIER_URL: 'https://gw.example/v1',
    LUMEY_FRONTIER_API_KEY: 'k',
  } as NodeJS.ProcessEnv;

  const ctxA: RouteRequestContext = { ...CTX, projectId: 'pA' };
  const ctxB: RouteRequestContext = { ...CTX, projectId: 'pB' };

  function twoPolicies() {
    prismaMock.modelRoutePolicy.findMany.mockResolvedValue([
      policyRow({ id: 'polA', name: 'A-selfhosted-strict', matchRules: { projectId: 'pA' }, orderedTargets: [{ kind: 'SELF_HOSTED' }], fallbackRules: { strict: true } }),
      policyRow({ id: 'polB', name: 'B-frontier-then-local', matchRules: { projectId: 'pB' }, orderedTargets: [{ kind: 'FRONTIER' }, { kind: 'LOCAL' }], fallbackRules: {} }),
    ] as never);
  }

  it('routes A→SELF_HOSTED and B→FRONTIER from the same env when both are healthy', async () => {
    twoPolicies();
    const a = await resolveRoute(ctxA, ENV3);
    const b = await resolveRoute(ctxB, ENV3);
    expect(a.kind).toBe('SELF_HOSTED');
    expect(a.decision.policyId).toBe('polA');
    expect(b.kind).toBe('FRONTIER');
    expect(b.decision.policyId).toBe('polB');
  });

  it('A stays on SELF_HOSTED even when it is down (strict — never silently falls back)', async () => {
    twoPolicies();
    probeSpy.mockImplementation(async (kind: string) => ({ status: kind === 'SELF_HOSTED' ? 'unreachable' : 'healthy' }));
    const a = await resolveRoute(ctxA, ENV3);
    // Strict + single declared tier: keeps SELF_HOSTED so the run fails with a
    // clear model error, rather than leaking to LOCAL or the paid FRONTIER tier.
    expect(a.kind).toBe('SELF_HOSTED');
    expect(a.decision.fallback).toBeFalsy(); // no fallback edge — it never left SELF_HOSTED
    // B is entirely unaffected by A's provider being down.
    const b = await resolveRoute(ctxB, ENV3);
    expect(b.kind).toBe('FRONTIER');
  });

  it('B falls FRONTIER→LOCAL when frontier is down, while A remains isolated on SELF_HOSTED', async () => {
    twoPolicies();
    probeSpy.mockImplementation(async (kind: string) => ({ status: kind === 'FRONTIER' ? 'unreachable' : 'healthy' }));
    const b = await resolveRoute(ctxB, ENV3);
    expect(b.kind).toBe('LOCAL'); // fell through its own ordered targets
    expect(b.decision.fallback).toMatchObject({ from: 'FRONTIER', to: 'LOCAL' });
    const a = await resolveRoute(ctxA, ENV3);
    expect(a.kind).toBe('SELF_HOSTED'); // unaffected
  });
});

describe('routeContextForRun', () => {
  it('assembles org + task facts from one read each', async () => {
    prismaMock.agentRun.findUnique.mockResolvedValue({ organizationId: 'org1' } as never);
    prismaMock.task.findUnique.mockResolvedValue({
      taskType: 'BUG', priority: 'P1', labels: ['risk:high'], projectId: 'p1',
    } as never);
    const ctx = await routeContextForRun({ runId: 'r1', taskId: 't1', agentId: 'a1', preferredModel: 'm' });
    expect(ctx).toMatchObject({
      organizationId: 'org1', runId: 'r1', agentId: 'a1', projectId: 'p1',
      taskType: 'BUG', priority: 'P1', labels: ['risk:high'], preferredModel: 'm',
    });
  });

  it('read failure yields bare facts (routing must not block the run)', async () => {
    prismaMock.agentRun.findUnique.mockRejectedValue(new Error('down') as never);
    prismaMock.task.findUnique.mockRejectedValue(new Error('down') as never);
    const ctx = await routeContextForRun({ runId: 'r1', taskId: 't1', agentId: 'a1' });
    expect(ctx.organizationId).toBe('');
    expect(ctx.labels).toEqual([]);
  });
});

describe('resolveRoute — budget gate', () => {
  function withBudget(spend: number, limit: number, policies: unknown[] = []) {
    // bindingLimits + spend both read via prismaMock; the SAME findMany serves
    // resolveRoute's policy list and the budget's rules read, so compose both.
    prismaMock.modelRoutePolicy.findMany.mockResolvedValue(
      [...policies, { ...policyRow({ id: 'budget', name: 'budget', matchRules: { taskType: 'NEVER' }, orderedTargets: [] }), budgetRules: { monthlyUsdMicros: limit } }] as never,
    );
    prismaMock.modelRequestLog.aggregate.mockResolvedValue({ _sum: { estimatedCostUsdMicros: spend } } as never);
  }

  it('policy path: an over-budget FRONTIER target falls through to the next target', async () => {
    withBudget(2_000_000, 1_000_000, [
      policyRow({ orderedTargets: [{ kind: 'FRONTIER' }, { kind: 'LOCAL' }] }),
    ]);
    const route = await resolveRoute(CTX, ENV);
    expect(route.kind).toBe('LOCAL');
    expect(route.decision.candidatesTried).toContain('FRONTIER:budget-exceeded');
  });

  it('default path: an over-budget frontier preference falls to the sovereign tier with the edge recorded', async () => {
    withBudget(2_000_000, 1_000_000);
    const route = await resolveRoute({ ...CTX, preferredModel: 'gpt-4o-mini' }, ENV);
    expect(route.kind).toBe('LOCAL');
    expect(route.decision.source).toBe('fallback');
    expect(route.decision.fallback).toMatchObject({ from: 'FRONTIER', to: 'LOCAL', reason: 'budget-exceeded' });
  });

  it('frontier-only deployment: the budget binds — the request fails loudly', async () => {
    withBudget(2_000_000, 1_000_000);
    const frontierOnly = {
      LUMEY_FRONTIER_MODEL: 'gpt-4o-mini',
      LUMEY_FRONTIER_URL: 'https://gw.example/v1',
      LUMEY_FRONTIER_API_KEY: 'k',
    } as NodeJS.ProcessEnv;
    await expect(resolveRoute(CTX, frontierOnly)).rejects.toThrow(/budget exhausted.*no sovereign tier/);
  });

  it('under budget: frontier proceeds untouched', async () => {
    withBudget(100, 1_000_000);
    const route = await resolveRoute({ ...CTX, preferredModel: 'gpt-4o-mini' }, ENV);
    expect(route.kind).toBe('FRONTIER');
    expect(route.decision.source).toBe('agent-policy');
  });
});

describe('resolveRoute — budget gate on the health-fallback walk (H1)', () => {
  it('an exhausted frontier budget is skipped even when the sovereign tier is down', async () => {
    // Budget exhausted + LOCAL unreachable + fallback on: previously routed to
    // FRONTIER past its ceiling; now frontier is skipped in the walk.
    prismaMock.modelRoutePolicy.findMany.mockResolvedValue(
      [{ ...policyRow({ id: 'budget', name: 'budget', matchRules: { taskType: 'NEVER' }, orderedTargets: [] }), budgetRules: { monthlyUsdMicros: 1_000_000 } }] as never,
    );
    prismaMock.modelRequestLog.aggregate.mockResolvedValue({ _sum: { estimatedCostUsdMicros: 2_000_000 } } as never);
    probeSpy.mockImplementation(async (kind: string) =>
      kind === 'LOCAL' ? { status: 'unreachable' } : { status: 'healthy' });

    const route = await resolveRoute(CTX, { ...ENV, LUMEY_MODEL_FALLBACK: 'true' });

    // Nothing usable within budget → the primary (LOCAL) is used anyway so the
    // run fails with a clear model error — but NEVER the over-budget paid tier.
    expect(route.kind).toBe('LOCAL');
    expect(route.decision.candidatesTried).toContain('FRONTIER:budget-exceeded');
  });
});

/**
 * Gateway 2.0 end-to-end — routedModelClientForRun() as a whole, against a real
 * Postgres. The audit flagged this as a HIGH gap: the pieces (resolveRoute,
 * buildClientForTarget, the flight recorder) are unit-tested in isolation, but
 * the wired path — resolve a route, attach the flight recorder, make a
 * completion, and land an explainable row in ModelRequestLog — was never proven
 * together. A routing that's correct but never audited is a silent hole in the
 * "metrics/traces/gateway logs must reflect actual runtime behavior" contract.
 *
 * fetch is stubbed (no real model); everything else is real: env-with-org
 * providers, policy resolution, and the ModelRequestLog write.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { getTestPrisma, prepareSchema, resetDb, disconnectTestPrisma, ensureTestOrg } from './harness';
import { routedModelClientForRun } from '../../modules/agent-runtime/runtime/model/factory';
import { getApiFallbackMode, setApiFallbackMode } from '../../services/apiFallback.service';
import type { RouteRequestContext } from '../../modules/agent-runtime/runtime/model/routingPolicy';

const prisma = getTestPrisma();

beforeAll(async () => { await prepareSchema(); });
beforeEach(async () => { await resetDb(); });
afterAll(async () => { await disconnectTestPrisma(); vi.unstubAllGlobals(); });

let seq = 0;

/** A fetch that returns a canned OpenAI-shaped completion with usage. */
function stubOkFetch() {
  const fn = (async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message: { content: 'done' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 },
    }),
  })) as unknown as typeof fetch;
  vi.stubGlobal('fetch', fn);
}

function stubErrorFetch() {
  const fn = (async () => ({ ok: false, status: 500, text: async () => 'upstream boom', json: async () => ({}) })) as unknown as typeof fetch;
  vi.stubGlobal('fetch', fn);
}

const LOCAL_ENV = { LUMEY_LOCAL_MODEL: 'qwen2.5-coder:14b', LUMEY_LOCAL_MODEL_URL: 'http://localhost:11434/v1' } as NodeJS.ProcessEnv;

async function ctxFor(): Promise<RouteRequestContext> {
  const organizationId = await ensureTestOrg();
  return { organizationId, runId: `run-${seq++}`, agentId: `agent-${seq}`, projectId: `proj-${seq}`, taskType: 'BUG', priority: 'P1', labels: [], preferredModel: null };
}

/** The audit write is fire-and-forget — poll briefly for the row. */
async function waitForLog(runId: string, tries = 40) {
  for (let i = 0; i < tries; i++) {
    const row = await prisma.modelRequestLog.findFirst({ where: { runId } });
    if (row) return row;
    await new Promise((r) => setTimeout(r, 25));
  }
  return null;
}

describe('routedModelClientForRun — decision is resolved AND audited', () => {
  it('default routing: a completion lands a ModelRequestLog row with the decision', async () => {
    stubOkFetch();
    const ctx = await ctxFor();
    const client = await routedModelClientForRun(ctx, LOCAL_ENV);
    const res = await client.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(res.content).toBe('done');

    const log = await waitForLog(ctx.runId!);
    expect(log, 'a ModelRequestLog row must be written for the run').not.toBeNull();
    expect(log!.organizationId).toBe(ctx.organizationId);
    expect(log!.providerKind).toBe('LOCAL');
    expect(log!.model).toBe('qwen2.5-coder:14b');
    expect(log!.outcome).toBe('ok');
    expect(log!.inputTokens).toBe(12);
    expect(log!.outputTokens).toBe(7);
    // The explainable decision is persisted, not just the outcome.
    expect((log!.routeDecision as { source?: string }).source).toBe('default');
  });

  it('policy routing: the logged decision names the matching policy', async () => {
    stubOkFetch();
    const ctx = await ctxFor();
    // A policy that pins THIS project to LOCAL (a real ModelRoutePolicy row).
    await prisma.modelRoutePolicy.create({
      data: {
        organizationId: ctx.organizationId, name: 'pin-local', enabled: true,
        matchRules: { projectId: ctx.projectId } as object,
        orderedTargets: [{ kind: 'LOCAL' }] as object,
        fallbackRules: {} as object, budgetRules: {} as object,
      },
    });
    const client = await routedModelClientForRun(ctx, LOCAL_ENV);
    await client.complete({ messages: [{ role: 'user', content: 'hi' }] });

    const log = await waitForLog(ctx.runId!);
    expect(log).not.toBeNull();
    const decision = log!.routeDecision as { source?: string; policyName?: string };
    expect(decision.source).toBe('route-policy');
    expect(decision.policyName).toBe('pin-local');
  });

  it('a failed upstream is audited as outcome=error (the gateway log tells the truth)', async () => {
    stubErrorFetch();
    const ctx = await ctxFor();
    const client = await routedModelClientForRun(ctx, LOCAL_ENV);
    await expect(client.complete({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toBeDefined();

    const log = await waitForLog(ctx.runId!);
    expect(log, 'even a failed model call must be audited').not.toBeNull();
    expect(log!.outcome).toBe('error');
  });
});

describe('streamed replies (how agents run by default)', () => {
  it('land in the request log with their tokens, like buffered ones', async () => {
    const body = 'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":7,"total_tokens":19}}\n\ndata: [DONE]\n';
    vi.stubGlobal('fetch', (async (url: string) => (url.endsWith('/chat/completions') ? new Response(body) : new Response('{}', { status: 404 }))) as unknown as typeof fetch);
    const ctx = await ctxFor();
    const client = await routedModelClientForRun(ctx, LOCAL_ENV);
    for await (const chunk of client.stream({ messages: [{ role: 'user', content: 'x' }] })) void chunk;
    expect(await waitForLog(ctx.runId!)).toMatchObject({ outcome: 'ok', inputTokens: 12, outputTokens: 7, providerKind: 'LOCAL' });
  });
});

describe('the API fallback setting', () => {
  it('is off by default, and saving it keeps the other settings', async () => {
    const id = await ensureTestOrg();
    expect(await getApiFallbackMode(id, {})).toBe('off');
    expect(await getApiFallbackMode(id, { LUMEY_API_FALLBACK: 'ask' })).toBe('ask');
    await prisma.organization.update({ where: { id }, data: { settings: { theme: 'dark' } } });
    await setApiFallbackMode(id, 'auto');
    expect(await getApiFallbackMode(id, {})).toBe('auto');
    await setApiFallbackMode(id, 'off'); // a saved "off" beats the deployment default
    expect(await getApiFallbackMode(id, { LUMEY_API_FALLBACK: 'auto' })).toBe('off');
    expect((await prisma.organization.findUniqueOrThrow({ where: { id } })).settings).toEqual({ theme: 'dark', apiFallback: 'off' });
  });
});

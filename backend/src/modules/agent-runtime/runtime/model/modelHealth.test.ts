import { describe, it, expect, vi, beforeEach } from 'vitest';
import { probeProvider, probeProviderCached, resetHealthCache } from './modelHealth';

const okFetch = (status: number) => vi.fn().mockResolvedValue({ ok: status >= 200 && status < 300, status } as Response);

describe('probeProvider', () => {
  const env = { LUMEY_FRONTIER_URL: 'https://api.z.ai/api/paas/v4', LUMEY_FRONTIER_API_KEY: 'k' } as NodeJS.ProcessEnv;

  it('reports unreachable when the tier is not configured (no fetch)', async () => {
    const fetchImpl = vi.fn();
    const h = await probeProvider('FRONTIER', {} as NodeJS.ProcessEnv, { fetchImpl });
    expect(h.status).toBe('unreachable');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('healthy on a 2xx, and hits <baseUrl>/models with the bearer key', async () => {
    const fetchImpl = okFetch(200);
    const h = await probeProvider('FRONTIER', env, { fetchImpl });
    expect(h.status).toBe('healthy');
    expect(h.httpStatus).toBe(200);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.z.ai/api/paas/v4/models');
    expect((init as RequestInit).headers).toMatchObject({ Authorization: 'Bearer k' });
  });

  it('auth_failed on 401/403', async () => {
    expect((await probeProvider('FRONTIER', env, { fetchImpl: okFetch(401) })).status).toBe('auth_failed');
    expect((await probeProvider('FRONTIER', env, { fetchImpl: okFetch(403) })).status).toBe('auth_failed');
  });

  it('reachable (but unhealthy) on other non-2xx', async () => {
    const h = await probeProvider('FRONTIER', env, { fetchImpl: okFetch(404) });
    expect(h.status).toBe('reachable');
    expect(h.detail).toBe('HTTP 404');
  });

  it('unreachable when the request throws (network / timeout)', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    const h = await probeProvider('FRONTIER', env, { fetchImpl });
    expect(h.status).toBe('unreachable');
    expect(h.detail).toBe('timeout');
  });

  it('local tier probes Ollama without an auth header', async () => {
    const fetchImpl = okFetch(200);
    await probeProvider('LOCAL', { LUMEY_LOCAL_MODEL: 'qwen' } as NodeJS.ProcessEnv, { fetchImpl });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('http://localhost:11434/v1/models');
    expect((init as RequestInit).headers).toEqual({});
  });
});

describe('probeProviderCached', () => {
  const env = { LUMEY_FRONTIER_URL: 'https://api.z.ai/api/paas/v4', LUMEY_FRONTIER_API_KEY: 'k' } as NodeJS.ProcessEnv;
  beforeEach(() => resetHealthCache());

  it('probes once within the TTL window and reuses the result', async () => {
    const fetchImpl = okFetch(200);
    const a = await probeProviderCached('FRONTIER', env, { fetchImpl, ttlMs: 30_000, now: 1000 });
    const b = await probeProviderCached('FRONTIER', env, { fetchImpl, ttlMs: 30_000, now: 1000 + 5000 }); // still in window
    expect(a.status).toBe('healthy');
    expect(b).toEqual(a);
    expect(fetchImpl).toHaveBeenCalledTimes(1); // second call served from cache
  });

  it('re-probes after the TTL expires', async () => {
    const fetchImpl = okFetch(200);
    await probeProviderCached('FRONTIER', env, { fetchImpl, ttlMs: 30_000, now: 1000 });
    await probeProviderCached('FRONTIER', env, { fetchImpl, ttlMs: 30_000, now: 1000 + 30_001 }); // past TTL
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('caches per tier independently', async () => {
    const fetchImpl = okFetch(200);
    await probeProviderCached('FRONTIER', env, { fetchImpl, now: 1000 });
    await probeProviderCached('LOCAL', { LUMEY_LOCAL_MODEL: 'q' } as NodeJS.ProcessEnv, { fetchImpl, now: 1000 });
    expect(fetchImpl).toHaveBeenCalledTimes(2); // distinct tiers → distinct probes
  });
});

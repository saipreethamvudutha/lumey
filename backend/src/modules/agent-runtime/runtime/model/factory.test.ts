import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createLocalModelClient, createFrontierModelClient, buildClientForTarget, modelClientFromEnv, modelClientForContext, modelClientForContextWithFallback } from './factory';

// The fallback resolver consults cached health; drive it directly per tier.
const { probeSpy } = vi.hoisted(() => ({ probeSpy: vi.fn() }));
vi.mock('./modelHealth', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  probeProviderCached: probeSpy,
}));

function captureFetch() {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return Object.assign(fn, { calls });
}

const REQ = { messages: [{ role: 'user' as const, content: 'hi' }] };

describe('createLocalModelClient', () => {
  it('defaults to the local Ollama endpoint and sends no auth header', async () => {
    const f = captureFetch();
    await createLocalModelClient({ model: 'llama3.1', fetchImpl: f }).complete(REQ);
    expect(f.calls[0].url).toBe('http://localhost:11434/v1/chat/completions');
    expect((f.calls[0].init.headers as Record<string, string>).authorization).toBeUndefined();
  });

  it('honours an explicit baseUrl (e.g. a vLLM server)', async () => {
    const f = captureFetch();
    await createLocalModelClient({ model: 'mixtral', baseUrl: 'http://gpu-box:8000/v1', fetchImpl: f }).complete(REQ);
    expect(f.calls[0].url).toBe('http://gpu-box:8000/v1/chat/completions');
  });
});

describe('tier auth invariant — LOCAL never authenticates, SELF_HOSTED may', () => {
  // Pins the product rule the operator relies on: "LOCAL is for no-auth local
  // servers; an Ollama behind a bearer token must be configured as SELF_HOSTED,
  // not LOCAL." Enforced by buildClientForTarget: the LOCAL branch never reads
  // an API key, so even keys sitting in env can't turn into an Authorization
  // header on a LOCAL request.
  const headersOf = (f: ReturnType<typeof captureFetch>) => f.calls[0].init.headers as Record<string, string>;

  afterEach(() => { vi.unstubAllGlobals(); });

  it('a LOCAL client sends no Authorization even when API keys sit in env', async () => {
    const f = captureFetch();
    vi.stubGlobal('fetch', f);
    // Env is polluted with every key — a LOCAL run must ignore all of them.
    const env = {
      LUMEY_LOCAL_MODEL_URL: 'http://localhost:11434/v1',
      LUMEY_SELFHOSTED_API_KEY: 'sk-selfhosted-should-not-be-used',
      LUMEY_FRONTIER_API_KEY: 'sk-frontier-should-not-be-used',
    } as NodeJS.ProcessEnv;
    await buildClientForTarget('LOCAL', 'llama3.1', env).complete(REQ);
    expect(headersOf(f).authorization).toBeUndefined();
  });

  it('a SELF_HOSTED client sends the bearer when LUMEY_SELFHOSTED_API_KEY is set', async () => {
    const f = captureFetch();
    vi.stubGlobal('fetch', f);
    const env = {
      LUMEY_SELFHOSTED_URL: 'http://gpu-box:8000/v1',
      LUMEY_SELFHOSTED_API_KEY: 'sk-self',
    } as NodeJS.ProcessEnv;
    await buildClientForTarget('SELF_HOSTED', 'qwen2.5-coder', env).complete(REQ);
    expect(headersOf(f).authorization).toBe('Bearer sk-self');
  });

  it('a SELF_HOSTED client with NO key sends no Authorization (auth is optional)', async () => {
    const f = captureFetch();
    vi.stubGlobal('fetch', f);
    const env = { LUMEY_SELFHOSTED_URL: 'http://gpu-box:8000/v1' } as NodeJS.ProcessEnv;
    await buildClientForTarget('SELF_HOSTED', 'qwen2.5-coder', env).complete(REQ);
    expect(headersOf(f).authorization).toBeUndefined();
  });
});

describe('createFrontierModelClient', () => {
  it('requires an API key', () => {
    expect(() =>
      createFrontierModelClient({ baseUrl: 'https://gw/v1', model: 'big', apiKey: '', fetchImpl: vi.fn() as unknown as typeof fetch }),
    ).toThrow(/apiKey/);
  });

  it('sends the bearer token', async () => {
    const f = captureFetch();
    await createFrontierModelClient({ baseUrl: 'https://gw/v1', model: 'big', apiKey: 'sk-live', fetchImpl: f }).complete(REQ);
    expect((f.calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer sk-live');
  });
});

describe('modelClientFromEnv', () => {
  it('builds a local client by default', () => {
    expect(modelClientFromEnv({ LUMEY_LOCAL_MODEL: 'llama3.1' } as NodeJS.ProcessEnv).model).toBe('llama3.1');
  });

  it('throws when no provider is configured at all', () => {
    expect(() => modelClientFromEnv({} as NodeJS.ProcessEnv)).toThrow(/no model provider configured/);
  });

  it('builds a frontier client when selected and fully configured', () => {
    const c = modelClientFromEnv({
      LUMEY_MODEL_BACKEND: 'frontier',
      LUMEY_FRONTIER_URL: 'https://gw/v1',
      LUMEY_FRONTIER_MODEL: 'big',
      LUMEY_FRONTIER_API_KEY: 'sk',
    } as NodeJS.ProcessEnv);
    expect(c.model).toBe('big');
  });

  it('falls back to a configured tier when the backend hint is unconfigured', () => {
    // backend hints frontier but only local is set — the router uses local.
    const c = modelClientFromEnv({ LUMEY_MODEL_BACKEND: 'frontier', LUMEY_LOCAL_MODEL: 'qwen' } as NodeJS.ProcessEnv);
    expect(c.model).toBe('qwen');
  });
});

describe('modelClientForContext (per-agent routing)', () => {
  const env = {
    LUMEY_LOCAL_MODEL: 'qwen',
    LUMEY_SELFHOSTED_MODEL: 'mixtral',
    LUMEY_SELFHOSTED_URL: 'https://gpu/v1',
  } as NodeJS.ProcessEnv;

  it("routes to the tier serving the agent's preferred model", () => {
    expect(modelClientForContext({ preferredModel: 'mixtral' }, env).model).toBe('mixtral');
  });

  it('falls back to the default tier when the preference is unknown', () => {
    expect(modelClientForContext({ preferredModel: 'nope' }, env).model).toBe('qwen');
  });
});

describe('modelClientForContextWithFallback (health-probed fallback)', () => {
  // Local (sovereign default) + frontier both configured.
  const env = {
    LUMEY_LOCAL_MODEL: 'qwen',
    LUMEY_LOCAL_MODEL_URL: 'http://local/v1',
    LUMEY_FRONTIER_URL: 'https://gw/v1',
    LUMEY_FRONTIER_MODEL: 'big',
    LUMEY_FRONTIER_API_KEY: 'sk',
    LUMEY_MODEL_FALLBACK: 'true',
  } as NodeJS.ProcessEnv;

  beforeEach(() => probeSpy.mockReset());

  it('is opt-in: with fallback off it returns the primary and never probes', async () => {
    const c = await modelClientForContextWithFallback({}, { ...env, LUMEY_MODEL_FALLBACK: undefined });
    expect(c.model).toBe('qwen'); // local, sovereign-first
    expect(probeSpy).not.toHaveBeenCalled();
  });

  it('uses the primary when it is healthy (no fallback)', async () => {
    probeSpy.mockResolvedValue({ status: 'healthy' });
    const c = await modelClientForContextWithFallback({}, env);
    expect(c.model).toBe('qwen');
  });

  it('falls through to the next configured tier when the primary is unreachable', async () => {
    probeSpy.mockImplementation((kind: string) => Promise.resolve({ status: kind === 'LOCAL' ? 'unreachable' : 'healthy' }));
    const c = await modelClientForContextWithFallback({}, env);
    expect(c.model).toBe('big'); // fell over to frontier
  });

  it('returns the primary (so the run fails clearly) when nothing is reachable', async () => {
    probeSpy.mockResolvedValue({ status: 'unreachable' });
    const c = await modelClientForContextWithFallback({}, env);
    expect(c.model).toBe('qwen');
  });

  it('treats auth_failed as unusable and falls through', async () => {
    probeSpy.mockImplementation((kind: string) => Promise.resolve({ status: kind === 'LOCAL' ? 'auth_failed' : 'healthy' }));
    const c = await modelClientForContextWithFallback({}, env);
    expect(c.model).toBe('big');
  });

  it('throws when no provider is configured at all', async () => {
    await expect(modelClientForContextWithFallback({}, { LUMEY_MODEL_FALLBACK: 'true' } as NodeJS.ProcessEnv))
      .rejects.toThrow(/no model provider configured/);
  });
});

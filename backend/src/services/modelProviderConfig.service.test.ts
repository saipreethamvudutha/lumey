import '../test/prismaMock';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import { sealSecret, openSecret } from '../lib/secretBox';
import {
  listProviderConfigs,
  upsertProviderConfig,
  deleteProviderConfig,
  envWithOrgProviders,
} from './modelProviderConfig.service';
import { ValidationError, NotFoundError } from '../utils/errors';

beforeEach(() => vi.clearAllMocks());

describe('secretBox', () => {
  it('round-trips a secret and never stores it in the clear', () => {
    const sealed = sealSecret('sk-super-secret');
    expect(sealed).not.toContain('sk-super-secret');
    expect(sealed.startsWith('v1:')).toBe(true);
    expect(openSecret(sealed)).toBe('sk-super-secret');
  });

  it('rejects a tampered box', () => {
    const sealed = sealSecret('sk-x');
    const [v, iv, tag, ct] = sealed.split(':');
    const flipped = Buffer.from(ct, 'base64');
    flipped[0] ^= 0xff;
    expect(() => openSecret([v, iv, tag, flipped.toString('base64')].join(':'))).toThrow();
  });
});

describe('upsertProviderConfig', () => {
  it('seals the API key at rest and the view exposes only hasApiKey', async () => {
    prismaMock.modelProviderConfig.upsert.mockImplementation((async ({ create }: { create: Record<string, unknown> }) => ({
      ...create, updatedAt: new Date(),
    })) as never);
    const view = await upsertProviderConfig('org1', 'FRONTIER', {
      baseUrl: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-sonnet-4.6', apiKey: 'sk-or-123',
    });
    const stored = (prismaMock.modelProviderConfig.upsert.mock.calls[0][0] as any).create;
    expect(stored.apiKeySealed).not.toContain('sk-or-123'); // sealed, not plaintext
    expect(openSecret(stored.apiKeySealed)).toBe('sk-or-123');
    expect(view).not.toHaveProperty('apiKeySealed'); // never leaves the server
    expect(view.hasApiKey).toBe(true);
  });

  it('refuses an unknown kind, a keyless frontier, and a non-HTTPS frontier URL', async () => {
    await expect(upsertProviderConfig('org1', 'WEIRD', { model: 'm' })).rejects.toBeInstanceOf(ValidationError);
    prismaMock.modelProviderConfig.upsert.mockResolvedValue({ kind: 'FRONTIER', apiKeySealed: null } as never);
    await expect(
      upsertProviderConfig('org1', 'FRONTIER', { baseUrl: 'https://x.ai/v1', model: 'm' }),
    ).rejects.toThrow(/API key/);
    await expect(
      upsertProviderConfig('org1', 'FRONTIER', { baseUrl: 'http://insecure/v1', model: 'm', apiKey: 'k' }),
    ).rejects.toThrow(/HTTPS/);
  });

  it('LOCAL needs no baseUrl (defaults to Ollama); SELF_HOSTED requires one', async () => {
    prismaMock.modelProviderConfig.upsert.mockImplementation((async ({ create }: { create: Record<string, unknown> }) => ({ ...create, updatedAt: new Date() })) as never);
    await expect(upsertProviderConfig('org1', 'LOCAL', { model: 'qwen2.5-coder' })).resolves.toMatchObject({ kind: 'LOCAL' });
    await expect(upsertProviderConfig('org1', 'SELF_HOSTED', { model: 'm' })).rejects.toThrow(/base URL/);
  });
});

describe('a saved key', () => {
  const saved = { kind: 'FRONTIER', slot: 'FRONTIER', baseUrl: 'https://api.one.example/v1', apiKeySealed: 'v1:sealed' };

  it('has to be entered again when the address changes', async () => {
    prismaMock.modelProviderConfig.findUnique.mockResolvedValue(saved as never);
    await expect(upsertProviderConfig('org1', 'FRONTIER', { baseUrl: 'https://api.two.example/v1', model: 'm' })).rejects.toThrow(/enter the API key again/);
    // Nor may it travel in the open to the same server.
    prismaMock.modelProviderConfig.findUnique.mockResolvedValue({ ...saved, kind: 'SELF_HOSTED', slot: 'SELF_HOSTED', baseUrl: 'https://gpu.example/v1' } as never);
    await expect(upsertProviderConfig('org1', 'SELF_HOSTED', { baseUrl: 'http://gpu.example/v1', model: 'm' })).rejects.toThrow(/enter the API key again/);
    expect(prismaMock.modelProviderConfig.upsert).not.toHaveBeenCalled();
  });

  it('stays when only the model changes', async () => {
    prismaMock.modelProviderConfig.findUnique.mockResolvedValue(saved as never);
    prismaMock.modelProviderConfig.upsert.mockResolvedValue({ ...saved, model: 'n' } as never);
    await expect(upsertProviderConfig('org1', 'FRONTIER', { baseUrl: 'https://api.one.example/v2', model: 'n' })).resolves.toMatchObject({ hasApiKey: true });
  });

  it('is never sent to another connection\'s server', async () => {
    prismaMock.modelProviderConfig.findMany.mockResolvedValue([{ kind: 'SELF_HOSTED', slot: 'SELF_HOSTED', baseUrl: 'http://mine:8000/v1', model: 'm', apiKeySealed: null }] as never);
    const merged = await envWithOrgProviders('org1', { LUMEY_SELFHOSTED_URL: 'http://other:8000/v1', LUMEY_SELFHOSTED_API_KEY: 'theirs' } as never);
    expect(merged.LUMEY_SELFHOSTED_API_KEY).toBeUndefined();
  });
});

describe('envWithOrgProviders', () => {
  it('overlays enabled rows onto the canonical LUMEY_* keys with opened secrets', async () => {
    prismaMock.modelProviderConfig.findMany.mockResolvedValue([
      { kind: 'LOCAL', slot: 'LOCAL', baseUrl: 'http://gpu-box:11434/v1', model: 'qwen2.5-coder:32b', apiKeySealed: null, enabled: true },
      { kind: 'FRONTIER', slot: 'FRONTIER', baseUrl: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-sonnet-4.6', apiKeySealed: sealSecret('sk-or-42'), enabled: true },
    ] as never);
    const merged = await envWithOrgProviders('org1', { LUMEY_LOCAL_MODEL: 'env-model' } as never);
    expect(merged.LUMEY_LOCAL_MODEL).toBe('qwen2.5-coder:32b'); // DB wins over env
    expect(merged.LUMEY_LOCAL_MODEL_URL).toBe('http://gpu-box:11434/v1');
    expect(merged.LUMEY_FRONTIER_MODEL).toBe('anthropic/claude-sonnet-4.6');
    expect(merged.LUMEY_FRONTIER_API_KEY).toBe('sk-or-42'); // opened only here
  });

  it('no org / no rows → the env passes through untouched (same reference)', async () => {
    const env = { LUMEY_LOCAL_MODEL: 'x' } as never;
    expect(await envWithOrgProviders(null, env)).toBe(env);
    prismaMock.modelProviderConfig.findMany.mockResolvedValue([] as never);
    expect(await envWithOrgProviders('org1', env)).toBe(env);
  });

  it('a key that fails to open (rotated master) falls back to env for that tier instead of crashing', async () => {
    prismaMock.modelProviderConfig.findMany.mockResolvedValue([
      { kind: 'FRONTIER', slot: 'FRONTIER', baseUrl: 'https://x/v1', model: 'm', apiKeySealed: 'v1:bad:bad:bad', enabled: true },
    ] as never);
    const merged = await envWithOrgProviders('org1', { LUMEY_FRONTIER_API_KEY: 'env-key' } as never);
    expect(merged.LUMEY_FRONTIER_API_KEY).toBe('env-key');
  });
});

describe('list/delete', () => {
  it('list maps rows to redacted views', async () => {
    prismaMock.modelProviderConfig.findMany.mockResolvedValue([
      { kind: 'LOCAL', slot: 'LOCAL', baseUrl: null, model: 'qwen', apiKeySealed: null, enabled: true, updatedAt: new Date() },
    ] as never);
    const rows = await listProviderConfigs('org1');
    expect(rows[0]).toMatchObject({ kind: 'LOCAL', model: 'qwen', hasApiKey: false });
  });

  it('delete of a missing row is a clear 404', async () => {
    prismaMock.modelProviderConfig.findFirst.mockResolvedValue(null);
    await expect(deleteProviderConfig('org1', 'LOCAL')).rejects.toBeInstanceOf(NotFoundError);
  });
});

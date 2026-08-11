import { describe, it, expect } from 'vitest';
import { estimateCostUsdMicros, parsePricingTable } from './modelPricing';

const ENV = {
  LUMEY_MODEL_PRICING: JSON.stringify({
    'gpt-4o-mini': { inputPer1k: 150, outputPer1k: 600 },
    'gpt-4o': { inputPer1k: 2500, outputPer1k: 10000 },
  }),
} as NodeJS.ProcessEnv;

describe('parsePricingTable', () => {
  it('parses a valid table and drops malformed entries', () => {
    const env = {
      LUMEY_MODEL_PRICING: JSON.stringify({
        good: { inputPer1k: 1, outputPer1k: 2 },
        negative: { inputPer1k: -1, outputPer1k: 2 },
        wrongShape: { in: 1 },
      }),
    } as NodeJS.ProcessEnv;
    expect(parsePricingTable(env)).toEqual({ good: { inputPer1k: 1, outputPer1k: 2 } });
  });

  it('returns {} for unset or malformed JSON (visible, not fatal)', () => {
    expect(parsePricingTable({} as NodeJS.ProcessEnv)).toEqual({});
    expect(parsePricingTable({ LUMEY_MODEL_PRICING: 'not json' } as NodeJS.ProcessEnv)).toEqual({});
  });
});

describe('estimateCostUsdMicros', () => {
  it('sovereign tiers cost 0 — the product story', () => {
    expect(estimateCostUsdMicros('LOCAL', 'qwen2.5-coder:14b', 100_000, 50_000, 0, ENV)).toBe(0);
    expect(estimateCostUsdMicros('SELF_HOSTED', 'llama3.1-70b', 100_000, 50_000, 0, ENV)).toBe(0);
  });

  it('prices frontier models from the deployment table', () => {
    // 10k in @150/1k + 2k out @600/1k = 1500 + 1200 = 2700 micros
    expect(estimateCostUsdMicros('FRONTIER', 'gpt-4o-mini', 10_000, 2_000, 0, ENV)).toBe(2700);
  });

  it('longest prefix wins (dated snapshots price like their base model)', () => {
    // gpt-4o-2024-08-06 → matches 'gpt-4o' (longer than nothing), NOT gpt-4o-mini
    expect(estimateCostUsdMicros('FRONTIER', 'gpt-4o-2024-08-06', 1_000, 1_000, 0, ENV)).toBe(12_500);
    // exact match beats prefix: gpt-4o-mini has its own row even though gpt-4o prefixes it
    expect(estimateCostUsdMicros('FRONTIER', 'gpt-4o-mini', 1_000, 1_000, 0, ENV)).toBe(750);
  });

  it('unknown frontier model → null (never guessed), unknown tier → null', () => {
    expect(estimateCostUsdMicros('FRONTIER', 'mystery-model', 1_000, 1_000, 0, ENV)).toBeNull();
    expect(estimateCostUsdMicros('unknown', 'x', 1_000, 1_000, 0, ENV)).toBeNull();
  });
});

// Phase 1 needs cost-per-task to MOVE when caching lands. Without a cached-token
// term the metric that defines "done" cannot observe the feature at all.
describe('estimateCostUsdMicros — cached input tokens', () => {
  const CACHED_ENV = {
    LUMEY_MODEL_PRICING: JSON.stringify({
      'disc': { inputPer1k: 1000, outputPer1k: 2000, cachedInputPer1k: 100 },
      'nodisc': { inputPer1k: 1000, outputPer1k: 2000 },
    }),
  } as NodeJS.ProcessEnv;

  it('bills cached tokens at the cache rate, fresh tokens at full rate', () => {
    // 10k prompt of which 8k cached: 2k @1000/1k + 8k @100/1k + 1k out @2000/1k
    //   = 2000 + 800 + 2000 = 4800
    expect(estimateCostUsdMicros('FRONTIER', 'disc', 10_000, 1_000, 8_000, CACHED_ENV)).toBe(4800);
  });

  it('cached tokens are a SUBSET of input, not an addition', () => {
    // Same 10k prompt: pricing all of it fresh costs more than pricing 8k cached.
    const fresh = estimateCostUsdMicros('FRONTIER', 'disc', 10_000, 1_000, 0, CACHED_ENV)!;
    const cached = estimateCostUsdMicros('FRONTIER', 'disc', 10_000, 1_000, 8_000, CACHED_ENV)!;
    expect(fresh).toBe(12_000);
    expect(cached).toBeLessThan(fresh);
  });

  // An unconfigured discount must never make caching look free.
  it('without a cache rate, cached tokens bill at the full input rate', () => {
    const withCache = estimateCostUsdMicros('FRONTIER', 'nodisc', 10_000, 1_000, 8_000, CACHED_ENV);
    const without = estimateCostUsdMicros('FRONTIER', 'nodisc', 10_000, 1_000, 0, CACHED_ENV);
    expect(withCache).toBe(without);
  });

  it('clamps a provider reporting more cached than prompt tokens', () => {
    // Unclamped this drives `fresh` negative and the cost below the floor.
    const bogus = estimateCostUsdMicros('FRONTIER', 'disc', 1_000, 0, 999_999, CACHED_ENV)!;
    expect(bogus).toBe(100); // all 1k billed at the cache rate, never less
    expect(bogus).toBeGreaterThan(0);
  });

  it('keeps a malformed cache rate from making the model unpriced', () => {
    const env = { LUMEY_MODEL_PRICING: JSON.stringify({ m: { inputPer1k: 1000, outputPer1k: 2000, cachedInputPer1k: -5 } }) } as NodeJS.ProcessEnv;
    expect(parsePricingTable(env)).toEqual({ m: { inputPer1k: 1000, outputPer1k: 2000 } });
    expect(estimateCostUsdMicros('FRONTIER', 'm', 1_000, 0, 1_000, env)).toBe(1000);
  });
});

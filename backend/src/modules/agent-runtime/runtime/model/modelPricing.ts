/**
 * Model pricing — the honest cost story behind the gateway's Cost KPI (PR6).
 *
 * Costs are **USD micros** (1e-6 USD) so budget math stays in integers.
 * The rules, in order of honesty:
 *
 *  * LOCAL / SELF_HOSTED → **0**. Sovereign tiers have no marginal token
 *    cost — that IS the product story ("what did staying local save us?").
 *    GPU amortization is a capacity question, not a per-request one.
 *  * FRONTIER → priced from the deployment's own table
 *    (`LUMEY_MODEL_PRICING`, JSON: model → per-1k-token micros). Prices are
 *    a commercial fact of the deployment's contract, not something we
 *    hardcode and let go stale.
 *  * Unknown frontier model → **null** (cost unknown). We never guess: a
 *    dashboard that shows "$0.00" for an unpriced frontier model is lying;
 *    "unpriced" is a fixable configuration state.
 *
 * Example:
 *   LUMEY_MODEL_PRICING='{"gpt-4o-mini":{"inputPer1k":150,"outputPer1k":600}}'
 *   (that's $0.00015/1k in, $0.0006/1k out)
 *
 * With a cache discount — the third field is optional and defaults to the
 * full input rate:
 *   LUMEY_MODEL_PRICING='{"gpt-4o-mini":{"inputPer1k":150,"outputPer1k":600,"cachedInputPer1k":15}}'
 */

export interface ModelPrice {
  /** USD micros per 1,000 input tokens. */
  inputPer1k: number;
  /** USD micros per 1,000 output tokens. */
  outputPer1k: number;
  /**
   * USD micros per 1,000 **cached** input tokens, when the deployment's
   * contract discounts them (commonly ~10% of the input rate).
   *
   * Omitted → cached tokens bill at the full input rate. That default is
   * deliberate and asymmetric: an unconfigured discount can only ever
   * *overstate* cost, never understate it. Caching cannot appear to save money
   * that the contract does not actually save.
   */
  cachedInputPer1k?: number;
}

/** Parse the deployment pricing table. Malformed JSON → {} (and the caller's
 *  costs read as unknown — visible, not fatal). */
export function parsePricingTable(env: NodeJS.ProcessEnv = process.env): Record<string, ModelPrice> {
  const raw = env.LUMEY_MODEL_PRICING;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const table: Record<string, ModelPrice> = {};
    for (const [model, price] of Object.entries(parsed)) {
      const p = price as { inputPer1k?: unknown; outputPer1k?: unknown; cachedInputPer1k?: unknown };
      if (typeof p?.inputPer1k === 'number' && typeof p?.outputPer1k === 'number' && p.inputPer1k >= 0 && p.outputPer1k >= 0) {
        // A malformed cache rate drops to "unset" rather than rejecting the
        // whole row: losing the discount is visible in the cost, losing the
        // model's price entirely reads as "unpriced" and hides it.
        const cached = typeof p.cachedInputPer1k === 'number' && p.cachedInputPer1k >= 0 ? p.cachedInputPer1k : undefined;
        table[model] = { inputPer1k: p.inputPer1k, outputPer1k: p.outputPer1k, ...(cached !== undefined ? { cachedInputPer1k: cached } : {}) };
      }
    }
    return table;
  } catch {
    return {};
  }
}

/** Longest-prefix match so `gpt-4o` prices `gpt-4o-2024-08-06` without listing
 *  every dated snapshot. Exact match wins. */
function priceForModel(table: Record<string, ModelPrice>, model: string): ModelPrice | null {
  if (table[model]) return table[model];
  let best: { key: string; price: ModelPrice } | null = null;
  for (const [key, price] of Object.entries(table)) {
    if (model.startsWith(key) && (!best || key.length > best.key.length)) best = { key, price };
  }
  return best?.price ?? null;
}

/**
 * Estimated cost of one inference in USD micros — 0 for sovereign tiers,
 * table-priced for frontier, null when the frontier model isn't priced.
 *
 * `cachedInputTokens` is a **subset of** `inputTokens`, matching the
 * OpenAI-compatible wire convention (`prompt_tokens_details.cached_tokens`
 * counts tokens already included in `prompt_tokens`). Anthropic's native shape
 * is the opposite — `cache_read_input_tokens` is reported *alongside*
 * `input_tokens` — so any future Anthropic-native client must add them before
 * calling this, or every cached read is billed twice. The subset is clamped
 * here rather than trusted: a provider reporting more cached than prompt tokens
 * would otherwise drive the cost negative.
 */
export function estimateCostUsdMicros(
  providerKind: string,
  model: string,
  inputTokens: number,
  outputTokens: number,
  cachedInputTokens = 0,
  env: NodeJS.ProcessEnv = process.env,
): number | null {
  if (providerKind === 'LOCAL' || providerKind === 'SELF_HOSTED') return 0;
  if (providerKind !== 'FRONTIER') return null; // unknown tier — don't guess
  const price = priceForModel(parsePricingTable(env), model);
  if (!price) return null;
  const cached = Math.min(Math.max(cachedInputTokens, 0), Math.max(inputTokens, 0));
  const fresh = Math.max(inputTokens, 0) - cached;
  const cachedRate = price.cachedInputPer1k ?? price.inputPer1k;
  return Math.round((fresh / 1000) * price.inputPer1k + (cached / 1000) * cachedRate + (outputTokens / 1000) * price.outputPer1k);
}

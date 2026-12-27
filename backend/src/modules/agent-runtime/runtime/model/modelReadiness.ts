/**
 * "Can agents really work with this model here?" — for the Models page. A server that
 * answers is not enough: the model may be missing, unable to call tools, given too small
 * a window, or running mostly on the processor.
 */
import type { ModelProviderKind } from './modelProviders';
import { endpointFor } from './modelHealth';
import { describeModelRuntime, ollamaRoot, resetModelRuntimeCache } from './modelRuntime';

export interface ModelReadiness {
  /** Prompt and reply together, as runs will use it. Null = the server does not say. */
  readonly contextWindow: number | null;
  readonly promptTokens: number | null;
  /** The largest window the model supports, when known. */
  readonly modelMax: number | null;
  readonly supportsTools: boolean | null;
  /** Share of the loaded model in graphics memory, 0-100. Null = not loaded, or not said. */
  readonly gpuPercent: number | null;
  readonly warnings: string[];
}

const SMALL_WINDOW = 16_000;

async function gpuShare(baseUrl: string, model: string, fetchImpl: typeof fetch): Promise<number | null> {
  try {
    const res = await fetchImpl(`${ollamaRoot(baseUrl)}/api/ps`, { signal: AbortSignal.timeout(3_000) });
    const { models } = (await res.json()) as { models?: { name?: string; model?: string; size?: number; size_vram?: number }[] };
    const loaded = models?.find((m) => [m.name, m.model].some((n) => n === model || n === `${model}:latest`));
    return loaded?.size ? Math.round(((loaded.size_vram ?? 0) / loaded.size) * 100) : null;
  } catch {
    return null;
  }
}

export async function checkReadiness(
  kind: ModelProviderKind,
  model: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<ModelReadiness | null> {
  const { baseUrl, apiKey } = endpointFor(kind, env);
  if (!baseUrl) return null;
  resetModelRuntimeCache();
  const runtime = await describeModelRuntime({ kind, baseUrl, model, apiKey, env, fetchImpl });
  const ollama = runtime.wire === 'ollama';
  const gpuPercent = ollama ? await gpuShare(baseUrl, model, fetchImpl) : null;
  const window = runtime.limits?.contextWindow ?? null;

  const warnings: string[] = [];
  if (runtime.installed === false) {
    warnings.push(ollama ? `${model} is not installed on this server. Install it there with: ollama pull ${model}` : `This server does not list a model called ${model}.`);
  }
  if (runtime.supportsTools === false) warnings.push('This model cannot call tools, so agents cannot work with it. Choose one that can.');
  if (window === null && kind !== 'FRONTIER') {
    warnings.push('This server does not say how much text the model can hold. Set LUMEY_MODEL_CONTEXT_TOKENS so long tasks are not cut off.');
  } else if (window !== null && window < SMALL_WINDOW) {
    warnings.push(`A context of ${window.toLocaleString('en-US')} tokens is small for coding. Long tasks will be summarized often.`);
  }
  if (gpuPercent !== null && gpuPercent < 90) {
    warnings.push(`Only ${gpuPercent}% of the model fits in graphics memory, so replies are slow. Use a smaller model or lower LUMEY_MODEL_CONTEXT_TOKENS.`);
  }
  return {
    contextWindow: window,
    promptTokens: runtime.limits?.promptTokens ?? null,
    modelMax: runtime.limits?.modelMax ?? null,
    supportsTools: runtime.supportsTools,
    gpuPercent,
    warnings,
  };
}

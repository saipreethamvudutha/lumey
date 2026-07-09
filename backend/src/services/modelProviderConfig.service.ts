/**
 * Per-org model provider connections — the DB-backed layer over the env-var
 * tiers. An operator saves a tier's endpoint/model/API key from the Gateway UI
 * and every run for that org uses it; tiers with no row keep falling back to
 * the deployment env. The API key is sealed at rest (secretBox) and NEVER
 * returned by any read — reads expose only `hasApiKey`.
 *
 * Integration is deliberately shallow: `envWithOrgProviders` overlays a row's
 * values onto the same env keys the whole routing/factory stack already reads
 * (LUMEY_LOCAL_*, LUMEY_SELFHOSTED_*, LUMEY_FRONTIER_*), so routing policies,
 * health probes, budgets, and the flight recorder all keep working unchanged.
 */
import prisma from '../config/database';
import { sealSecret, openSecret } from '../lib/secretBox';
import { logger } from '../lib/logger';
import { NotFoundError, ValidationError } from '../utils/errors';
import type { ModelProviderKind } from '../modules/agent-runtime/runtime/model/modelProviders';

const KINDS: ModelProviderKind[] = ['LOCAL', 'SELF_HOSTED', 'FRONTIER'];

export interface ProviderConfigView {
  kind: ModelProviderKind;
  baseUrl: string | null;
  model: string;
  hasApiKey: boolean;
  enabled: boolean;
  /** Per-provider in-flight request cap (governor). null = env/unlimited. */
  maxConcurrentRequests: number | null;
  updatedAt: Date;
}

function toView(row: { kind: string; baseUrl: string | null; model: string; apiKeySealed: string | null; enabled: boolean; maxConcurrentRequests: number | null; updatedAt: Date }): ProviderConfigView {
  return {
    kind: row.kind as ModelProviderKind,
    baseUrl: row.baseUrl,
    model: row.model,
    hasApiKey: Boolean(row.apiKeySealed),
    enabled: row.enabled,
    maxConcurrentRequests: row.maxConcurrentRequests,
    updatedAt: row.updatedAt,
  };
}

/** The org's saved provider connections (key redacted to a boolean). */
export async function listProviderConfigs(organizationId: string): Promise<ProviderConfigView[]> {
  const rows = await prisma.modelProviderConfig.findMany({ where: { organizationId }, orderBy: { kind: 'asc' } });
  return rows.map(toView);
}

export interface UpsertProviderConfigInput {
  baseUrl?: string | null;
  model: string;
  /** Set = replace the stored key; null = clear it; undefined = keep as-is. */
  apiKey?: string | null;
  enabled?: boolean;
  /** Per-provider in-flight cap; null clears it (env default), undefined keeps. */
  maxConcurrentRequests?: number | null;
}

/** Create/update one tier's connection for the org. */
export async function upsertProviderConfig(
  organizationId: string,
  kind: string,
  input: UpsertProviderConfigInput,
): Promise<ProviderConfigView> {
  if (!KINDS.includes(kind as ModelProviderKind)) {
    throw new ValidationError(`Unknown provider kind "${kind}" (expected LOCAL | SELF_HOSTED | FRONTIER).`);
  }
  const model = input.model?.trim();
  if (!model) throw new ValidationError('A model id is required.');
  const baseUrl = input.baseUrl?.trim() || null;
  if (kind !== 'LOCAL' && !baseUrl) {
    throw new ValidationError(`${kind} needs a base URL.`);
  }
  if (baseUrl) {
    try {
      const u = new URL(baseUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
      if (kind === 'FRONTIER' && u.protocol !== 'https:') {
        throw new ValidationError('A frontier endpoint must be HTTPS — an API key would travel in the clear.');
      }
    } catch (e) {
      if (e instanceof ValidationError) throw e;
      throw new ValidationError('baseUrl must be a valid http(s) URL.');
    }
  }
  if (kind === 'FRONTIER' && input.apiKey === null) {
    throw new ValidationError('A frontier connection requires an API key.');
  }
  if (input.maxConcurrentRequests != null && (!Number.isInteger(input.maxConcurrentRequests) || input.maxConcurrentRequests < 1)) {
    throw new ValidationError('maxConcurrentRequests must be a positive integer, or null to clear it.');
  }

  const sealed = input.apiKey === undefined ? undefined : input.apiKey === null ? null : sealSecret(input.apiKey);
  const row = await prisma.modelProviderConfig.upsert({
    where: { organizationId_kind: { organizationId, kind } },
    create: {
      organizationId,
      kind,
      baseUrl,
      model,
      apiKeySealed: sealed ?? null,
      enabled: input.enabled ?? true,
      maxConcurrentRequests: input.maxConcurrentRequests ?? null,
    },
    update: {
      baseUrl,
      model,
      ...(sealed !== undefined ? { apiKeySealed: sealed } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.maxConcurrentRequests !== undefined ? { maxConcurrentRequests: input.maxConcurrentRequests } : {}),
    },
  });
  if (row.kind === 'FRONTIER' && !row.apiKeySealed) {
    throw new ValidationError('A frontier connection requires an API key.');
  }
  return toView(row);
}

/** Remove one tier's connection — the org falls back to the deployment env. */
export async function deleteProviderConfig(organizationId: string, kind: string): Promise<void> {
  const { count } = await prisma.modelProviderConfig.deleteMany({ where: { organizationId, kind } });
  if (count === 0) throw new NotFoundError('Provider connection');
}

/**
 * The deployment env with the org's ENABLED provider rows overlaid onto the
 * canonical LUMEY_* keys — the single seam through which DB configs reach the
 * routing engine, health probes, and client factory untouched. A sealed key
 * that fails to open (rotated master) logs and falls back to env for that tier
 * rather than failing the run with a cryptic crypto error.
 */
export async function envWithOrgProviders(
  organizationId: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<NodeJS.ProcessEnv> {
  if (!organizationId) return env;
  const rows = await prisma.modelProviderConfig.findMany({ where: { organizationId, enabled: true } });
  if (rows.length === 0) return env;

  const merged: NodeJS.ProcessEnv = { ...env };
  for (const row of rows) {
    let apiKey: string | undefined;
    if (row.apiKeySealed) {
      try {
        apiKey = openSecret(row.apiKeySealed);
      } catch (err) {
        logger.error({ err, organizationId, kind: row.kind }, '[model-providers] stored API key failed to open — falling back to env for this tier');
        continue;
      }
    }
    // A per-provider concurrency cap overlays onto the same env key the
    // governor reads (LUMEY_<KIND>_MAX_CONCURRENT), so an operator setting it
    // from the Gateway UI needs no env change. null = leave the env default.
    const cap = row.maxConcurrentRequests;
    switch (row.kind) {
      case 'LOCAL':
        merged.LUMEY_LOCAL_MODEL = row.model;
        if (row.baseUrl) merged.LUMEY_LOCAL_MODEL_URL = row.baseUrl;
        if (cap != null) merged.LUMEY_LOCAL_MAX_CONCURRENT = String(cap);
        break;
      case 'SELF_HOSTED':
        merged.LUMEY_SELFHOSTED_MODEL = row.model;
        merged.LUMEY_SELFHOSTED_URL = row.baseUrl ?? merged.LUMEY_SELFHOSTED_URL;
        if (apiKey) merged.LUMEY_SELFHOSTED_API_KEY = apiKey;
        if (cap != null) merged.LUMEY_SELFHOSTED_MAX_CONCURRENT = String(cap);
        break;
      case 'FRONTIER':
        merged.LUMEY_FRONTIER_MODEL = row.model;
        merged.LUMEY_FRONTIER_URL = row.baseUrl ?? merged.LUMEY_FRONTIER_URL;
        if (apiKey) merged.LUMEY_FRONTIER_API_KEY = apiKey;
        if (cap != null) merged.LUMEY_FRONTIER_MAX_CONCURRENT = String(cap);
        break;
    }
  }
  return merged;
}

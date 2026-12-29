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
 *
 * A tier has one main connection and may have more, for example two paid providers.
 * Each further one is the same env with its own values laid over it, so everything
 * that takes an env works with any of them.
 */
import { randomUUID } from 'node:crypto';
import type { ModelProviderConfig } from '@prisma/client';
import prisma from '../config/database';
import { sealSecret, openSecret } from '../lib/secretBox';
import { logger } from '../lib/logger';
import { NotFoundError, ValidationError } from '../utils/errors';
import { parsePricingTable } from '../modules/agent-runtime/runtime/model/modelPricing';
import type { ModelProviderKind } from '../modules/agent-runtime/runtime/model/modelProviders';

const KINDS: ModelProviderKind[] = ['LOCAL', 'SELF_HOSTED', 'FRONTIER'];

/** Dollars per million tokens, in millionths of a dollar. */
export interface ConnectionPrice {
  input: number;
  output: number;
  /** Null = cached text costs the full price. */
  cached: number | null;
}

export interface ProviderConfigView {
  id: string;
  kind: ModelProviderKind;
  /** The one a tier uses when nothing more specific is chosen. */
  main: boolean;
  label: string | null;
  backup: boolean;
  price: ConnectionPrice | null;
  baseUrl: string | null;
  model: string;
  hasApiKey: boolean;
  enabled: boolean;
  /** Per-provider in-flight request cap (governor). null = env/unlimited. */
  maxConcurrentRequests: number | null;
  updatedAt: Date;
}

function toView(row: ModelProviderConfig): ProviderConfigView {
  return {
    id: row.id,
    kind: row.kind as ModelProviderKind,
    main: row.slot === row.kind,
    label: row.label,
    backup: row.backup,
    price: row.priceInputPerMTok != null && row.priceOutputPerMTok != null ? { input: row.priceInputPerMTok, output: row.priceOutputPerMTok, cached: row.priceCachedPerMTok } : null,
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
  const rows = await prisma.modelProviderConfig.findMany({ where: { organizationId }, orderBy: [{ kind: 'asc' }, { createdAt: 'asc' }] });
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
  label?: string | null;
  /** May stand in when another connection of its tier cannot answer. */
  backup?: boolean;
  price?: ConnectionPrice | null;
}

/** Create or update a tier's main connection for the org. */
export function upsertProviderConfig(organizationId: string, kind: string, input: UpsertProviderConfigInput): Promise<ProviderConfigView> {
  return save(organizationId, kind, kind, input);
}

export const MAX_CONNECTIONS = 12;

/** Add a connection next to the ones a tier has. The first one of a tier is its main one. */
export async function addConnection(organizationId: string, kind: string, input: UpsertProviderConfigInput): Promise<ProviderConfigView> {
  if (kind === 'LOCAL') throw new ValidationError('There is one local connection. Add a server of your own as self-hosted instead.');
  const existing = await prisma.modelProviderConfig.findMany({ where: { organizationId }, select: { slot: true } });
  if (existing.length >= MAX_CONNECTIONS) throw new ValidationError(`An organization can have ${MAX_CONNECTIONS} connections at most.`);
  const hasMain = existing.some((c) => c.slot === kind) || Boolean(process.env[kind === 'FRONTIER' ? 'LUMEY_FRONTIER_MODEL' : 'LUMEY_SELFHOSTED_MODEL']);
  if (hasMain && !input.label?.trim()) throw new ValidationError('Give this connection a name, so people can tell it from the others.');
  return save(organizationId, kind, hasMain ? `${kind}:${randomUUID().slice(0, 8)}` : kind, input);
}

export async function updateConnection(organizationId: string, id: string, input: UpsertProviderConfigInput): Promise<ProviderConfigView> {
  const row = await prisma.modelProviderConfig.findFirst({ where: { id, organizationId }, select: { kind: true, slot: true } });
  if (!row) throw new NotFoundError('Connection');
  return save(organizationId, row.kind, row.slot, input);
}

async function save(organizationId: string, kind: string, slot: string, input: UpsertProviderConfigInput): Promise<ProviderConfigView> {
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

  const before = await prisma.modelProviderConfig.findUnique({ where: { organizationId_slot: { organizationId, slot } } });
  // A saved key goes only to the server it was entered for.
  if (before?.apiKeySealed && input.apiKey === undefined && originOf(before.baseUrl) !== originOf(baseUrl)) {
    throw new ValidationError('The address changed, so enter the API key again.');
  }
  if (kind === 'FRONTIER' && !input.apiKey && !before?.apiKeySealed) throw new ValidationError('A frontier connection requires an API key.');
  const price = input.price;
  if (price && [price.input, price.output, price.cached ?? 0].some((n) => !Number.isInteger(n) || n < 0 || n > 2_000_000_000)) {
    throw new ValidationError('A price is an amount per million tokens, from 0 up.');
  }

  const sealed = input.apiKey === undefined ? undefined : input.apiKey === null ? null : sealSecret(input.apiKey);
  const label = input.label?.trim().slice(0, 60) || null;
  const extras = {
    ...(input.label !== undefined ? { label } : {}),
    ...(input.backup !== undefined ? { backup: input.backup } : {}),
    ...(price !== undefined ? { priceInputPerMTok: price?.input ?? null, priceOutputPerMTok: price?.output ?? null, priceCachedPerMTok: price?.cached ?? null } : {}),
  };
  const row = await prisma.modelProviderConfig.upsert({
    where: { organizationId_slot: { organizationId, slot } },
    create: {
      organizationId, kind, slot, baseUrl, model, ...extras,
      apiKeySealed: sealed ?? null,
      enabled: input.enabled ?? true,
      maxConcurrentRequests: input.maxConcurrentRequests ?? null,
    },
    update: {
      baseUrl, model, ...extras,
      ...(sealed !== undefined ? { apiKeySealed: sealed } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.maxConcurrentRequests !== undefined ? { maxConcurrentRequests: input.maxConcurrentRequests } : {}),
    },
  });
  return toView(row);
}

/** With the scheme, so a saved key never moves from https to http either. */
const originOf = (url: string | null): string => {
  try {
    return url ? new URL(url).origin : '';
  } catch {
    return '';
  }
};

/** Remove a tier's main connection. The next one takes its place; with none left, the deployment env applies. */
export async function deleteProviderConfig(organizationId: string, kind: string): Promise<void> {
  const row = await prisma.modelProviderConfig.findFirst({ where: { organizationId, slot: kind }, select: { id: true } });
  if (!row) throw new NotFoundError('Provider connection');
  await removeConnection(organizationId, row.id);
}

export async function removeConnection(organizationId: string, id: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const row = await tx.modelProviderConfig.findFirst({ where: { id, organizationId } });
    if (!row) throw new NotFoundError('Provider connection');
    await tx.modelProviderConfig.delete({ where: { id } });
    if (row.slot !== row.kind) return;
    const next = await tx.modelProviderConfig.findFirst({ where: { organizationId, kind: row.kind, enabled: true }, orderBy: { createdAt: 'asc' } });
    if (next) await tx.modelProviderConfig.update({ where: { id: next.id }, data: { slot: next.kind } });
  });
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
  return rows.filter((r) => r.slot === r.kind).reduce(overlay, env);
}

/** One more connection of a tier, ready to use: `env` is the environment in which it is that tier's connection. */
export interface ExtraConnection {
  readonly id: string;
  readonly kind: ModelProviderKind;
  readonly label: string;
  readonly model: string;
  readonly backup: boolean;
  readonly env: NodeJS.ProcessEnv;
}

/** The connections a tier has besides its main one, oldest first. */
export async function extraConnections(organizationId: string | null | undefined, env: NodeJS.ProcessEnv = process.env): Promise<ExtraConnection[]> {
  if (!organizationId) return [];
  const rows = await prisma.modelProviderConfig.findMany({ where: { organizationId, enabled: true }, orderBy: { createdAt: 'asc' } });
  return (rows ?? []).filter((r) => r.slot !== r.kind).flatMap((r) => {
    const own = overlay(env, r);
    // Its key could not be opened. Never use another connection's key in its place.
    if (own === env) return [];
    return [{ id: r.id, kind: r.kind as ModelProviderKind, label: r.label ?? r.model, model: r.model, backup: r.backup, env: own }];
  });
}

/** Env names per tier. A connection replaces its tier's values as a whole, so nothing of another one is left over. */
const KEYS: Record<ModelProviderKind, { model: string; url: string; key?: string; cap: string }> = {
  LOCAL: { model: 'LUMEY_LOCAL_MODEL', url: 'LUMEY_LOCAL_MODEL_URL', cap: 'LUMEY_LOCAL_MAX_CONCURRENT' },
  SELF_HOSTED: { model: 'LUMEY_SELFHOSTED_MODEL', url: 'LUMEY_SELFHOSTED_URL', key: 'LUMEY_SELFHOSTED_API_KEY', cap: 'LUMEY_SELFHOSTED_MAX_CONCURRENT' },
  FRONTIER: { model: 'LUMEY_FRONTIER_MODEL', url: 'LUMEY_FRONTIER_URL', key: 'LUMEY_FRONTIER_API_KEY', cap: 'LUMEY_FRONTIER_MAX_CONCURRENT' },
};

/** Lay one row over the env. Returns the same env when the row's key cannot be opened. */
function overlay(env: NodeJS.ProcessEnv, row: ModelProviderConfig): NodeJS.ProcessEnv {
  const names = KEYS[row.kind as ModelProviderKind];
  if (!names) return env;
  let apiKey: string | undefined;
  if (row.apiKeySealed) {
    try {
      apiKey = openSecret(row.apiKeySealed);
    } catch (err) {
      logger.error({ err, organizationId: row.organizationId, kind: row.kind }, '[model-providers] stored API key failed to open — not using this connection');
      return env;
    }
  }
  const merged: NodeJS.ProcessEnv = { ...env, [names.model]: row.model };
  if (row.baseUrl) merged[names.url] = row.baseUrl;
  if (names.key && apiKey) merged[names.key] = apiKey;
  // A key from the deployment belongs to the deployment's server, not to this one.
  else if (names.key && row.baseUrl && row.baseUrl !== env[names.url]) delete merged[names.key];
  if (row.maxConcurrentRequests != null) merged[names.cap] = String(row.maxConcurrentRequests);
  if (row.priceInputPerMTok != null && row.priceOutputPerMTok != null) {
    merged.LUMEY_MODEL_PRICING = JSON.stringify({
      ...parsePricingTable(env),
      [row.model]: { inputPer1k: row.priceInputPerMTok / 1000, outputPer1k: row.priceOutputPerMTok / 1000, ...(row.priceCachedPerMTok != null ? { cachedInputPer1k: row.priceCachedPerMTok / 1000 } : {}) },
    });
  }
  return merged;
}

/**
 * ModelRoutePolicy CRUD (PR6) — the admin surface behind the Gateway page.
 * Org-scoped by construction: every call takes the caller's organizationId
 * from the session; a cross-org id answers NotFound (never Forbidden).
 * JSON shapes are validated at the route layer (validators/gateway.schema);
 * the routing semantics live in runtime/model/routingPolicy.ts.
 */
import prisma from '../config/database';
import { NotFoundError } from '../utils/errors';
import type { Prisma } from '@prisma/client';

export interface RoutePolicyInput {
  name: string;
  enabled?: boolean;
  matchRules?: Record<string, unknown>;
  orderedTargets: Array<{ kind: string; model?: string }>;
  fallbackRules?: Record<string, unknown>;
  budgetRules?: Record<string, unknown>;
}

export async function listRoutePolicies(organizationId: string) {
  return prisma.modelRoutePolicy.findMany({
    where: { organizationId },
    orderBy: { createdAt: 'asc' }, // evaluation order — oldest first, matches the engine
  });
}

export async function createRoutePolicy(organizationId: string, input: RoutePolicyInput) {
  return prisma.modelRoutePolicy.create({
    data: {
      organizationId,
      name: input.name,
      enabled: input.enabled ?? true,
      matchRules: (input.matchRules ?? {}) as Prisma.InputJsonValue,
      orderedTargets: input.orderedTargets as unknown as Prisma.InputJsonValue,
      fallbackRules: (input.fallbackRules ?? {}) as Prisma.InputJsonValue,
      budgetRules: (input.budgetRules ?? {}) as Prisma.InputJsonValue,
    },
  });
}

export async function updateRoutePolicy(organizationId: string, id: string, input: Partial<RoutePolicyInput>) {
  const existing = await prisma.modelRoutePolicy.findFirst({ where: { id, organizationId } });
  if (!existing) throw new NotFoundError('Route policy');
  return prisma.modelRoutePolicy.update({
    where: { id },
    data: {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.matchRules !== undefined ? { matchRules: input.matchRules as Prisma.InputJsonValue } : {}),
      ...(input.orderedTargets !== undefined ? { orderedTargets: input.orderedTargets as unknown as Prisma.InputJsonValue } : {}),
      ...(input.fallbackRules !== undefined ? { fallbackRules: input.fallbackRules as Prisma.InputJsonValue } : {}),
      ...(input.budgetRules !== undefined ? { budgetRules: input.budgetRules as Prisma.InputJsonValue } : {}),
    },
  });
}

export async function deleteRoutePolicy(organizationId: string, id: string) {
  const existing = await prisma.modelRoutePolicy.findFirst({ where: { id, organizationId } });
  if (!existing) throw new NotFoundError('Route policy');
  await prisma.modelRoutePolicy.delete({ where: { id } });
}

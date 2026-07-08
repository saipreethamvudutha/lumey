/**
 * Agent skill packs — the "crew". A skill is a reusable bundle that shapes HOW
 * an agent works a task: a persona (system-prompt fragment), a tool subset (what
 * it may touch), and a preferred model. Org-scoped and operator-managed.
 *
 * The runtime resolves a task's skill at dispatch and layers it onto the run:
 *   - persona → appended to the system prompt;
 *   - allowedTools → INTERSECTED with the agent policy allowlist + the autonomy
 *     gate (a skill can only ever narrow, never widen, what an agent may do);
 *   - model → overrides the agent policy's preferred model for this run.
 *
 * This module is CRUD + the single resolve the runtime uses. All reads/writes are
 * org-scoped so one tenant never sees or edits another's crew.
 */
import { Prisma } from '@prisma/client';
import prisma from '../config/database';
import { ConflictError, NotFoundError, ValidationError } from '../utils/errors';

export interface SkillInput {
  name: string;
  slug?: string;
  description?: string | null;
  persona: string;
  /** Tool subset, or null/undefined for "all the agent's tools". */
  allowedTools?: string[] | null;
  model?: string | null;
  enabled?: boolean;
}

/** The resolved skill the runtime applies to a run (only what it needs). */
export interface ResolvedSkill {
  readonly id: string;
  readonly name: string;
  readonly persona: string;
  readonly allowedTools: string[] | null;
  readonly model: string | null;
}

/** Kebab-case a name into a stable slug when the caller doesn't supply one. */
function slugify(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
}

function normalizeTools(tools: string[] | null | undefined): string[] | null {
  if (tools == null) return null;
  const cleaned = tools.map((t) => String(t).trim()).filter(Boolean);
  return cleaned.length ? Array.from(new Set(cleaned)) : null;
}

export async function listSkills(organizationId: string) {
  return prisma.agentSkill.findMany({
    where: { organizationId },
    orderBy: [{ enabled: 'desc' }, { name: 'asc' }],
  });
}

export async function getSkill(organizationId: string, id: string) {
  const skill = await prisma.agentSkill.findFirst({ where: { id, organizationId } });
  if (!skill) throw new NotFoundError('Skill');
  return skill;
}

export async function createSkill(organizationId: string, input: SkillInput) {
  const slug = input.slug?.trim() || slugify(input.name);
  if (!slug) throw new ValidationError('A skill needs a name or an explicit slug.');
  const existing = await prisma.agentSkill.findUnique({
    where: { organizationId_slug: { organizationId, slug } },
    select: { id: true },
  });
  if (existing) throw new ConflictError(`A skill with slug "${slug}" already exists in this organization.`);
  return prisma.agentSkill.create({
    data: {
      organizationId,
      slug,
      name: input.name.trim(),
      description: input.description?.trim() || null,
      persona: input.persona,
      allowedTools: normalizeTools(input.allowedTools) ?? undefined,
      model: input.model?.trim() || null,
      enabled: input.enabled ?? true,
    },
  });
}

export async function updateSkill(organizationId: string, id: string, input: Partial<SkillInput>) {
  await getSkill(organizationId, id); // 404s if not this org's
  // Slug is immutable once set — it's the stable routing id. Name/persona/etc. move.
  return prisma.agentSkill.update({
    where: { id },
    data: {
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.description !== undefined ? { description: input.description?.trim() || null } : {}),
      ...(input.persona !== undefined ? { persona: input.persona } : {}),
      // An explicit null/[] clears the subset ("all the agent's tools") — use
      // Prisma.DbNull so the column is actually written, not skipped as undefined.
      ...(input.allowedTools !== undefined ? { allowedTools: normalizeTools(input.allowedTools) ?? Prisma.DbNull } : {}),
      ...(input.model !== undefined ? { model: input.model?.trim() || null } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    },
  });
}

export async function deleteSkill(organizationId: string, id: string) {
  await getSkill(organizationId, id);
  // Task.skillId is ON DELETE SET NULL, so routed tasks simply unroute.
  await prisma.agentSkill.delete({ where: { id } });
}

/**
 * Resolve the skill a run should use from its task, or null if the task isn't
 * routed to a skill (or the skill was disabled/deleted). The runtime calls this
 * once at dispatch. A disabled skill resolves to null — an operator can pause a
 * crew member without unrouting every task.
 */
export async function resolveSkillForTask(taskId: string): Promise<ResolvedSkill | null> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { skill: { select: { id: true, name: true, persona: true, allowedTools: true, model: true, enabled: true } } },
  });
  const skill = task?.skill;
  if (!skill || !skill.enabled) return null;
  const allowedTools = Array.isArray(skill.allowedTools)
    ? (skill.allowedTools as unknown[]).map(String)
    : null;
  return { id: skill.id, name: skill.name, persona: skill.persona, allowedTools, model: skill.model };
}

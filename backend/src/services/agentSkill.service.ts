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
 * A skill can also be attached to an agent, which then works with its guidance on every run.
 * Attached skills add words only: their tool list and model count when a card is routed to them.
 *
 * Any person on the staff can write a skill and edit their own. Choosing its model, or changing
 * one that somebody else's agent works with, takes the top role. Every change keeps a version.
 *
 * This module is CRUD + the resolves the runtime uses. All reads/writes are
 * org-scoped so one tenant never sees or edits another's crew.
 */
import { Prisma, UserRole, type AgentSkill } from '@prisma/client';
import { AGENT_TOOLS } from '../lib/agentTools';
import prisma from '../config/database';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../utils/errors';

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
  readonly version: number;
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
  // A name nobody has would quietly leave the agent without tools.
  const unknown = cleaned.filter((t) => !(AGENT_TOOLS as readonly string[]).includes(t) && !t.startsWith('mcp__'));
  if (unknown.length) throw new ValidationError(`Unknown tool: ${unknown.join(', ')}.`);
  return cleaned.length ? Array.from(new Set(cleaned)) : null;
}

export interface SkillEditor {
  id: string;
  role: UserRole;
  organizationId: string;
}

const PEOPLE = {
  createdBy: { select: { id: true, name: true } },
  agents: { select: { agent: { select: { id: true, name: true, agentProfile: { select: { character: true, color: true, ownerId: true } } } } } },
} as const;

const snapshot = (s: AgentSkill): Prisma.InputJsonValue => ({
  name: s.name, description: s.description, persona: s.persona, allowedTools: s.allowedTools as Prisma.InputJsonValue | null, model: s.model, enabled: s.enabled,
}) as Prisma.InputJsonValue;

const isTop = (e: SkillEditor) => e.role === UserRole.SUPER_ADMIN;

/** Their own skill, and only while no agent someone else answers for depends on it. */
async function assertMayChange(editor: SkillEditor, skillId: string): Promise<void> {
  const skill = await prisma.agentSkill.findFirst({ where: { id: skillId, organizationId: editor.organizationId }, include: PEOPLE });
  if (!skill) throw new NotFoundError('Skill');
  if (isTop(editor)) return;
  if (skill.createdById !== editor.id) throw new ForbiddenError('You can change only the skills you made. Make a copy to adapt this one.');
  const others = skill.agents.filter((a) => a.agent.agentProfile?.ownerId !== editor.id).map((a) => a.agent.name);
  if (others.length) throw new ForbiddenError(`${others.join(', ')} work${others.length === 1 ? 's' : ''} with this skill and you do not oversee them. Ask a super admin, or make a copy.`);
}

/** Someone who may not see agents gets the skills without who works with them. */
export async function listSkills(organizationId: string, canSeeAgents: boolean) {
  const skills = await prisma.agentSkill.findMany({
    where: { organizationId },
    include: PEOPLE,
    orderBy: [{ enabled: 'desc' }, { name: 'asc' }],
  });
  return canSeeAgents ? skills : skills.map((s) => ({ ...s, agents: [] }));
}

export async function getSkill(organizationId: string, id: string) {
  const skill = await prisma.agentSkill.findFirst({ where: { id, organizationId } });
  if (!skill) throw new NotFoundError('Skill');
  return skill;
}

export async function createSkill(editor: SkillEditor, input: SkillInput) {
  const { organizationId } = editor;
  if (input.model?.trim() && !isTop(editor)) throw new ForbiddenError('Only a super admin can tie a skill to a model.');
  const slug = input.slug?.trim() || slugify(input.name);
  if (!slug) throw new ValidationError('A skill needs a name or an explicit slug.');
  const existing = await prisma.agentSkill.findUnique({
    where: { organizationId_slug: { organizationId, slug } },
    select: { id: true },
  });
  if (existing) throw new ConflictError(`A skill with slug "${slug}" already exists in this organization.`);
  const skill = await prisma.agentSkill.create({
    data: {
      organizationId,
      slug,
      name: input.name.trim(),
      description: input.description?.trim() || null,
      persona: input.persona,
      allowedTools: normalizeTools(input.allowedTools) ?? undefined,
      model: input.model?.trim() || null,
      enabled: input.enabled ?? true,
      createdById: editor.id,
    },
  });
  await prisma.agentSkillVersion.create({ data: { skillId: skill.id, version: 1, snapshot: snapshot(skill), changedById: editor.id } });
  return skill;
}

export async function updateSkill(editor: SkillEditor, id: string, input: Partial<SkillInput>) {
  await assertMayChange(editor, id); // 404s if not this org's
  if (input.model !== undefined && !isTop(editor) && (input.model?.trim() || null) !== (await getSkill(editor.organizationId, id)).model) {
    throw new ForbiddenError('Only a super admin can tie a skill to a model.');
  }
  // Slug is immutable once set — it's the stable routing id. Name/persona/etc. move.
  return prisma.$transaction(async (tx) => {
   const skill = await tx.agentSkill.update({
    where: { id },
    data: {
      version: { increment: 1 },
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
   await tx.agentSkillVersion.create({ data: { skillId: id, version: skill.version, snapshot: snapshot(skill), changedById: editor.id } });
   return skill;
  });
}

/** Every version of a skill, newest first, with who wrote it. */
export async function listSkillVersions(organizationId: string, id: string) {
  await getSkill(organizationId, id);
  const versions = await prisma.agentSkillVersion.findMany({ where: { skillId: id }, orderBy: { version: 'desc' }, take: 100 });
  const people = await prisma.user.findMany({ where: { id: { in: versions.flatMap((v) => (v.changedById ? [v.changedById] : [])) } }, select: { id: true, name: true } });
  return versions.map(({ changedById, ...v }) => ({ ...v, changedBy: people.find((p) => p.id === changedById) ?? null }));
}

/** Together, attached skills must leave a small model room for the work itself. */
export const MAX_ATTACHED_SKILLS = 6;
export const MAX_ATTACHED_CHARS = 12_000;

/** Replace the set of skills an agent works with. The caller has checked who is asking. */
export async function setAgentSkills(organizationId: string, agentId: string, skillIds: readonly string[], actorId: string): Promise<void> {
  const ids = [...new Set(skillIds)];
  if (ids.length > MAX_ATTACHED_SKILLS) throw new ValidationError(`An agent can work with ${MAX_ATTACHED_SKILLS} skills at most.`);
  const found = await prisma.agentSkill.findMany({ where: { id: { in: ids }, organizationId }, select: { persona: true } });
  if (found.length !== ids.length) throw new NotFoundError('Skill');
  const chars = found.reduce((n, s) => n + s.persona.length, 0);
  if (chars > MAX_ATTACHED_CHARS) throw new ValidationError(`These skills are ${chars.toLocaleString('en-US')} characters together. The limit is ${MAX_ATTACHED_CHARS.toLocaleString('en-US')}, so the agent keeps room for the work.`);
  await prisma.$transaction([
    prisma.agentSkillAssignment.deleteMany({ where: { agentId, skillId: { notIn: ids } } }),
    prisma.agentSkillAssignment.createMany({ data: ids.map((skillId) => ({ agentId, skillId, addedById: actorId })), skipDuplicates: true }),
  ]);
}

/** The enabled skills attached to an agent, oldest first, as far as the room goes. */
export async function resolveAgentSkills(agentId: string): Promise<{ skills: ResolvedSkill[]; leftOut: string[] }> {
  const rows = await prisma.agentSkillAssignment.findMany({ where: { agentId, skill: { enabled: true } }, orderBy: [{ createdAt: 'asc' }, { skillId: 'asc' }], select: { skill: true } });
  const skills: ResolvedSkill[] = [];
  const leftOut: string[] = [];
  let room = MAX_ATTACHED_CHARS;
  for (const { skill: s } of rows) {
    // A skill can grow after it was attached.
    if (s.persona.length > room) { leftOut.push(s.name); continue; }
    room -= s.persona.length;
    skills.push({ id: s.id, name: s.name, version: s.version, persona: s.persona, allowedTools: null, model: null });
  }
  return { skills, leftOut };
}

/** How skills are put to the model. They guide the work; what is allowed is decided elsewhere. */
export function skillGuidance(attached: readonly ResolvedSkill[], card: ResolvedSkill | null): string[] {
  const own = attached.filter((s) => s.id !== card?.id);
  return [
    ...(own.length ? [`## Your skills\nWays of working you follow. They never change which tools or actions you are allowed.\n\n${own.map((s) => `### ${s.name}\n${s.persona}`).join('\n\n')}`] : []),
    ...(card ? [`## Your specialist role: ${card.name}\n${card.persona}`] : []),
  ];
}

export async function deleteSkill(editor: SkillEditor, id: string) {
  await assertMayChange(editor, id);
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
    select: { skill: { select: { id: true, name: true, version: true, persona: true, allowedTools: true, model: true, enabled: true } } },
  });
  const skill = task?.skill;
  if (!skill || !skill.enabled) return null;
  const allowedTools = Array.isArray(skill.allowedTools)
    ? (skill.allowedTools as unknown[]).map(String)
    : null;
  return { id: skill.id, name: skill.name, version: skill.version, persona: skill.persona, allowedTools, model: skill.model };
}

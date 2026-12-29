import './../test/prismaMock';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import { createSkill, resolveSkillForTask } from './agentSkill.service';
import { UserRole } from '@prisma/client';
import { ConflictError } from '../utils/errors';

const EDITOR = { id: 'u1', role: UserRole.ENGINEER, organizationId: 'org1' };

beforeEach(() => vi.clearAllMocks());

describe('createSkill', () => {
  it('derives a kebab-case slug from the name and normalises tools', async () => {
    prismaMock.agentSkill.findUnique.mockResolvedValue(null as never);
    prismaMock.agentSkill.create.mockResolvedValue({ id: 's1' } as never);
    await createSkill(EDITOR, { name: 'Backend Fixer', persona: 'Fix backend bugs.', allowedTools: ['read_file', 'read_file', 'write_file'] });
    expect(prismaMock.agentSkill.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId: 'org1',
        slug: 'backend-fixer',
        name: 'Backend Fixer',
        allowedTools: ['read_file', 'write_file'], // deduped
      }),
    });
  });

  it('rejects a duplicate slug in the same org', async () => {
    prismaMock.agentSkill.findUnique.mockResolvedValue({ id: 'existing' } as never);
    await expect(createSkill(EDITOR, { name: 'Docs', persona: 'Write docs.' })).rejects.toBeInstanceOf(ConflictError);
    expect(prismaMock.agentSkill.create).not.toHaveBeenCalled();
  });
});

describe('resolveSkillForTask', () => {
  it('returns the resolved skill for a routed task with an enabled skill', async () => {
    prismaMock.task.findUnique.mockResolvedValue({
      skill: { id: 's1', name: 'Backend Fixer', version: 3, persona: 'Fix backend bugs.', allowedTools: ['read_file', 'write_file'], model: 'claude-opus-4-8', enabled: true },
    } as never);
    const resolved = await resolveSkillForTask('t1');
    expect(resolved).toEqual({
      id: 's1', name: 'Backend Fixer', version: 3, persona: 'Fix backend bugs.',
      allowedTools: ['read_file', 'write_file'], model: 'claude-opus-4-8',
    });
  });

  it('resolves to null for a task with no skill', async () => {
    prismaMock.task.findUnique.mockResolvedValue({ skill: null } as never);
    expect(await resolveSkillForTask('t1')).toBeNull();
  });

  it('resolves to null when the routed skill is disabled (paused crew member)', async () => {
    prismaMock.task.findUnique.mockResolvedValue({
      skill: { id: 's1', name: 'Docs', persona: 'x', allowedTools: null, model: null, enabled: false },
    } as never);
    expect(await resolveSkillForTask('t1')).toBeNull();
  });
});

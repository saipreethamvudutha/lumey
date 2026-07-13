import { describe, it, expect } from 'vitest';
import { applyTaskSearch } from './task.queries';

/**
 * Board search now matches title OR description OR an exact task-number ref,
 * ANDed with whatever visibility/status constraints are already on `where`.
 */
describe('applyTaskSearch', () => {
  it('matches title AND description (case-insensitive) for a text query', () => {
    const where: Record<string, unknown> = { projectId: 'p1', clientVisible: true };
    applyTaskSearch(where, 'Login');
    expect(where.OR).toEqual([
      { title: { contains: 'Login', mode: 'insensitive' } },
      { description: { contains: 'Login', mode: 'insensitive' } },
    ]);
    // Existing constraints are preserved (search is ANDed, not replacing them).
    expect(where.projectId).toBe('p1');
    expect(where.clientVisible).toBe(true);
  });

  it('adds an exact taskNumber clause for a bare number', () => {
    const where: Record<string, unknown> = {};
    applyTaskSearch(where, '42');
    expect(where.OR).toContainEqual({ taskNumber: 42 });
  });

  it('adds an exact taskNumber clause for a `SLUG-42` ref', () => {
    const where: Record<string, unknown> = {};
    applyTaskSearch(where, 'PROJ-42');
    expect(where.OR).toContainEqual({ taskNumber: 42 });
    // Still also matches the text (harmless), so title/description are present.
    expect((where.OR as unknown[]).length).toBe(3);
  });

  it('does NOT add a taskNumber clause for a loose partial like "login v2"', () => {
    const where: Record<string, unknown> = {};
    applyTaskSearch(where, 'login v2');
    expect((where.OR as { taskNumber?: number }[]).some((c) => 'taskNumber' in c)).toBe(false);
  });

  it('is a no-op for empty / whitespace search (no OR added)', () => {
    const where: Record<string, unknown> = { projectId: 'p1' };
    applyTaskSearch(where, '   ');
    expect('OR' in where).toBe(false);
    applyTaskSearch(where, undefined);
    expect('OR' in where).toBe(false);
  });

  it('ignores an out-of-range number ref (no overflow clause)', () => {
    const where: Record<string, unknown> = {};
    applyTaskSearch(where, '99999999999999');
    expect((where.OR as { taskNumber?: number }[]).some((c) => 'taskNumber' in c)).toBe(false);
  });
});

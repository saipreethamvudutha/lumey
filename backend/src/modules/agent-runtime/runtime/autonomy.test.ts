import { describe, it, expect } from 'vitest';
import { autonomyGate, autonomyDenyPatterns, describeAutonomy, READ_ONLY_TOOLS, FINALIZE_TOOLS } from './autonomy';

const matchesAny = (patterns: RegExp[], cmd: string) => patterns.some((re) => re.test(cmd));

describe('autonomyDenyPatterns', () => {
  it('DRAFT blocks git commit AND push (no shelling around the finalize gate)', () => {
    const p = autonomyDenyPatterns('DRAFT');
    expect(matchesAny(p, 'git add -A && git commit -m x')).toBe(true);
    expect(matchesAny(p, 'git push origin HEAD:main')).toBe(true);
    expect(matchesAny(p, 'git status')).toBe(false); // read-only git is fine
  });

  it('EXECUTE_WITH_APPROVAL blocks a raw push (must go through open_pr) but allows commit', () => {
    const p = autonomyDenyPatterns('EXECUTE_WITH_APPROVAL');
    expect(matchesAny(p, 'git push origin x')).toBe(true);
    expect(matchesAny(p, 'git commit -m x')).toBe(false);
  });

  it('EXECUTE adds no extra denials (full autonomy)', () => {
    expect(autonomyDenyPatterns('EXECUTE')).toEqual([]);
  });
});

const BASE_APPROVAL: ReadonlySet<string> = new Set(['open_pr']);

describe('autonomyGate', () => {
  it('SUGGEST allows only read-only tools and gates nothing (nothing to gate)', () => {
    const g = autonomyGate('SUGGEST', BASE_APPROVAL);
    for (const t of READ_ONLY_TOOLS) expect(g.toolAllowed(t)).toBe(true);
    expect(g.toolAllowed('write_file')).toBe(false);
    expect(g.toolAllowed('git_commit')).toBe(false);
    expect(g.toolAllowed('open_pr')).toBe(false);
    expect(g.approvalTools.size).toBe(0);
  });

  it('DRAFT allows edit/test but never a finalize tool', () => {
    const g = autonomyGate('DRAFT', BASE_APPROVAL);
    expect(g.toolAllowed('write_file')).toBe(true);
    expect(g.toolAllowed('run_tests')).toBe(true);
    for (const t of FINALIZE_TOOLS) expect(g.toolAllowed(t)).toBe(false);
    // DRAFT can't reach a gated tool, so its approval set is empty.
    expect(g.approvalTools.size).toBe(0);
  });

  it('EXECUTE_WITH_APPROVAL allows everything but keeps the base approval gate', () => {
    const g = autonomyGate('EXECUTE_WITH_APPROVAL', BASE_APPROVAL);
    expect(g.toolAllowed('open_pr')).toBe(true);
    expect(g.toolAllowed('git_commit')).toBe(true);
    expect(g.approvalTools.has('open_pr')).toBe(true);
  });

  it('EXECUTE allows everything and drops every gate', () => {
    const g = autonomyGate('EXECUTE', BASE_APPROVAL);
    expect(g.toolAllowed('open_pr')).toBe(true);
    expect(g.approvalTools.size).toBe(0);
  });

  it('describeAutonomy returns a distinct human line per mode', () => {
    const lines = (['SUGGEST', 'DRAFT', 'EXECUTE_WITH_APPROVAL', 'EXECUTE'] as const).map(describeAutonomy);
    expect(new Set(lines).size).toBe(4);
    lines.forEach((l) => expect(l.length).toBeGreaterThan(0));
  });
});

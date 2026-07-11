/**
 * run.control — the dedicated agent-command permission (decoupled from
 * task.edit_*). Two regressions pinned here:
 *
 *   1. **The policy**: who may command agents by default. CLIENT must NOT hold
 *      run.control — clients never start/steer/approve agent runs, even if an
 *      admin later grants them task editing (the coupling this permission
 *      exists to break). Staff roles must hold it or every board grinds still.
 *
 *   2. **The gate**: every run-control route actually checks run.control — and
 *      none still piggybacks on task.edit_*. Shape-asserted on the routes file
 *      (same pattern as the claim-SQL shape test): the middleware behavior
 *      itself (grant → next, deny → 403) is pinned by authorize.test.ts, and
 *      the matrix lookup by rbac.service.test.ts, so this closes the wiring.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { UserRole, DEFAULT_ROLE_PERMISSIONS, PERMISSIONS } from '@exargen/shared';

describe('run.control — default role policy', () => {
  it('CLIENT never holds run.control (clients cannot command agents)', () => {
    expect(DEFAULT_ROLE_PERMISSIONS[UserRole.CLIENT]).not.toContain(PERMISSIONS.RUN_CONTROL);
  });

  it('staff roles hold run.control (boards keep working)', () => {
    for (const role of [UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.PRODUCT_MANAGER, UserRole.ENGINEER]) {
      expect(DEFAULT_ROLE_PERMISSIONS[role], `${role} should hold run.control`).toContain(PERMISSIONS.RUN_CONTROL);
    }
  });

  it('run.control stays decoupled: CLIENT gaining task editing must not imply agent control', () => {
    // The invariant this permission exists for: the two grants are distinct
    // keys, so an admin adding task.edit_own to CLIENT (e.g. to let clients
    // edit their own requests) cannot silently unlock agent commands.
    expect(PERMISSIONS.RUN_CONTROL).not.toBe(PERMISSIONS.TASK_EDIT_OWN);
    expect(PERMISSIONS.RUN_CONTROL).not.toBe(PERMISSIONS.TASK_EDIT_ANY);
  });
});

describe('run.control — route gates (shape)', () => {
  const src = readFileSync(path.resolve(__dirname, './agentRun.routes.ts'), 'utf8');

  it('all 8 run-control actions are gated on run.control', () => {
    const gates = src.match(/authorize\('run\.control'\)/g) ?? [];
    expect(gates.length).toBe(8); // start, cancel, rollback, pause, resume, answer, approve, reject
  });

  it('no run route still piggybacks on task.edit_*', () => {
    expect(src).not.toMatch(/task\.edit_any/);
    expect(src).not.toMatch(/task\.edit_own/);
  });
});

import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import type { Request, Response } from 'express';
import { requireHuman } from './requireHuman';

function call(user?: { userType: string }) {
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  const next = vi.fn();
  requireHuman({ user, method: 'POST', originalUrl: '/x' } as unknown as Request, res as unknown as Response, next);
  return { status: res.status.mock.calls[0]?.[0], passed: next.mock.calls.length === 1 };
}

describe('requireHuman', () => {
  it('lets a person through and stops agents and anonymous callers', () => {
    expect(call({ userType: 'HUMAN' })).toEqual({ status: undefined, passed: true });
    expect(call({ userType: 'AGENT' })).toEqual({ status: 403, passed: false });
    expect(call()).toEqual({ status: 401, passed: false });
  });

  // An agent holds staff permissions, so forgetting the gate on one of these
  // routes would let it approve its own work or lift its own limits.
  it.each([
    ['../modules/agent-runtime/agentRun.routes.ts', 'handler.approveRunApprovalHandler'],
    ['../modules/agent-runtime/agentRun.routes.ts', 'handler.rejectRunApprovalHandler'],
    ['../modules/agent-runtime/agentRun.routes.ts', 'handler.answerClarificationHandler'],
    ['../routes/agent.routes.ts', 'handler.updateAgentPolicyHandler'],
  ])('is wired in front of the human checkpoint (%s %s)', (file, handler) => {
    const src = readFileSync(path.resolve(__dirname, file), 'utf8');
    expect(src).toMatch(new RegExp(`requireHuman,\\s+${handler.replace('.', '\\.')}`));
  });
});

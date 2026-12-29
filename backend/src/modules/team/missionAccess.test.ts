import { describe, expect, it } from 'vitest';
import type { MissionStatus } from '@prisma/client';
import { withoutWaiting } from './missionAccess';

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
const mission = (status: MissionStatus, startedAt: Date | null = at(0)) => ({ status, startedAt, updatedAt: at(20) });

describe('the time limit of a mission', () => {
  it.each(['PLAN_READY', 'PAUSED', 'BLOCKED', 'AWAITING_REVIEW'] as const)('leaves out the time it was %s', (status) => {
    // 20 minutes of work, then 100 of waiting: it goes on as if it had started 20 minutes ago.
    expect(withoutWaiting(mission(status), at(120).getTime())).toEqual({ startedAt: at(100) });
  });

  it.each(['PLANNING', 'RUNNING', 'TAKEN_OVER'] as const)('keeps the start while it is %s', (status) => {
    expect(withoutWaiting(mission(status), at(120).getTime())).toEqual({});
  });

  it('has nothing to move before it started', () => {
    expect(withoutWaiting(mission('BLOCKED', null), at(120).getTime())).toEqual({});
  });
});

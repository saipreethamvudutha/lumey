import { describe, expect, it } from 'vitest';
import type { RunStatus } from '@prisma/client';
import { deriveActivity } from './roster';
import { failureReasons } from './missionWorkspace';

const now = new Date('2026-01-01T12:00:00Z');
const ago = (ms: number) => new Date(now.getTime() - ms);
const run = (status: string, over: object = {}) => ({
  id: 'r', taskId: 't', agentId: 'a', status: status as RunStatus, activity: null, activityAt: ago(0), error: null, updatedAt: ago(1000), endedAt: null, startedAt: ago(5000),
  missionStep: { kind: 'WORK', title: 'Write it', missionId: 'm' }, task: { title: 'Task' }, ...over,
});
const see = (over: Partial<Parameters<typeof deriveActivity>[0]>) => deriveActivity({ enabled: true, live: [], last: null, leads: [], createdAt: now, peersOf: () => [], now, ...over });

describe('what an agent is shown doing', () => {
  it.each([
    ['nothing', {}, 'idle'],
    ['switched off', { enabled: false, live: [run('RUNNING')] }, 'sleeping'],
    ['waiting for a person', { live: [run('AWAITING_INPUT')] }, 'blocked'],
    ['in a model call', { live: [run('RUNNING', { activity: 'thinking' })] }, 'thinking'],
    ['in a tool', { live: [run('RUNNING', { activity: 'tool:bash', activityAt: ago(60_000) })] }, 'working'],
    ['just out of a tool', { live: [run('RUNNING', { activity: 'after:write_file', activityAt: ago(1_000) })] }, 'working'],
    ['long out of a tool', { live: [run('RUNNING', { activity: 'after:write_file', activityAt: ago(20_000) })] }, 'thinking'],
    ['reviewing', { live: [run('RUNNING', { missionStep: { kind: 'REVIEW', title: 'Review', missionId: 'm' } })] }, 'reviewing'],
    ['queued', { live: [run('QUEUED')] }, 'waiting'],
    ['paused', { live: [run('PAUSED')] }, 'waiting'],
  ])('%s', (_what, over, state) => expect(see(over as never).state).toBe(state));
});

describe('failureReasons', () => {
  it('finds the cause among stack traces, once', () => {
    const out = '✖ a (1ms)\n  ReferenceError: assert is not defined\n      at TestContext.<anonymous> (file:///x/slug.test.js:8:3)\n✖ b (1ms)\n  ReferenceError: assert is not defined\n      at Test.run (node:internal/x:1:1)';
    expect(failureReasons(out)).toEqual(['ReferenceError: assert is not defined']);
  });
  it('says nothing when there is nothing to say', () => expect(failureReasons('ok 1\n# pass 1')).toEqual([]));
});

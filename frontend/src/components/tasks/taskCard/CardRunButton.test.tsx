/**
 * The board's "Run with agent" affordance must never lie: it appears only when
 * the card is genuinely dispatch-able AND the viewer may command agents. These
 * pin the gating (server enforces the same run.control + readiness gates, so a
 * visible button must always be a valid click).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { useAuthStore } from '@/stores/authStore';

const startSpy = vi.fn();
vi.mock('@/hooks/useAgentRuns', () => ({
  useStartTaskRun: () => ({ mutate: startSpy, isPending: false }),
}));

import { CardRunButton } from './CardRunButton';

const grant = (perms: string[]) => useAuthStore.setState({ permissions: perms } as never);
const readyTask = (over: Record<string, unknown> = {}) => ({
  id: 't1', status: 'TODO', acceptanceCriteria: [{ text: 'ship it', done: false }], latestRun: null, ...over,
});

beforeEach(() => { startSpy.mockClear(); grant(['run.control']); });

describe('CardRunButton', () => {
  it('renders for a dispatch-able task and starts a run on click', () => {
    render(<CardRunButton task={readyTask()} />);
    const btn = screen.getByRole('button', { name: /run this task with an agent/i });
    fireEvent.click(btn);
    expect(startSpy).toHaveBeenCalledTimes(1);
  });

  it('hidden without run.control permission (server would 403 anyway)', () => {
    grant([]);
    render(<CardRunButton task={readyTask()} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('hidden when the task is not agent-ready (no acceptance criteria)', () => {
    render(<CardRunButton task={readyTask({ acceptanceCriteria: [] })} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('hidden when a run is already live (ClaimLock owns the corner)', () => {
    render(<CardRunButton task={readyTask({ latestRun: { status: 'RUNNING' } })} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shown again once the run reaches a terminal state', () => {
    render(<CardRunButton task={readyTask({ latestRun: { status: 'FAILED' } })} />);
    expect(screen.getByRole('button')).toBeTruthy();
  });

  it('hidden on a DONE task', () => {
    render(<CardRunButton task={readyTask({ status: 'DONE' })} />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});

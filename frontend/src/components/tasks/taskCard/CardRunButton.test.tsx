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

  it('offers no BUTTON when the task is not agent-ready', () => {
    render(<CardRunButton task={readyTask({ acceptanceCriteria: [] })} />);
    // A visible button on this board must always be a valid click.
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('offers no BUTTON when a run is already live (ClaimLock owns the corner)', () => {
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

  // ── It must EXPLAIN, not just vanish ──
  //
  // An empty corner reads as "this feature does not exist" rather than "this
  // task is not ready". The whole distance to a first successful run can be one
  // acceptance criterion, and nothing on the board said so.
  describe('explains why it cannot run', () => {
    it('names the missing acceptance criteria, with the full sentence available', () => {
      render(<CardRunButton task={readyTask({ acceptanceCriteria: [] })} />);
      expect(screen.getByText(/needs criteria/i)).toBeTruthy();
      // The short label is for the corner; the full explanation is the one the
      // detail panel gives, so the two surfaces never disagree.
      expect(screen.getByTitle(/acceptance criterion/i)).toBeTruthy();
    });

    it('names a live run', () => {
      render(<CardRunButton task={readyTask({ latestRun: { status: 'RUNNING' } })} />);
      expect(screen.getByText(/run in flight/i)).toBeTruthy();
    });

    it('names a done task', () => {
      render(<CardRunButton task={readyTask({ status: 'DONE' })} />);
      expect(screen.getByText(/task is done/i)).toBeTruthy();
    });

    it('explains nothing to viewers who may not command agents', () => {
      // They cannot act on it, so the explanation would be noise — and it would
      // leak that the affordance exists at all.
      grant([]);
      render(<CardRunButton task={readyTask({ acceptanceCriteria: [] })} />);
      expect(screen.queryByText(/needs criteria/i)).toBeNull();
    });

    it('says nothing at all once the task IS runnable', () => {
      render(<CardRunButton task={readyTask()} />);
      expect(screen.queryByText(/needs criteria|run in flight|task is done/i)).toBeNull();
    });
  });
});

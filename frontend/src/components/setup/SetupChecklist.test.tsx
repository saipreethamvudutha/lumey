/**
 * The checklist is the first thing a new deployment reads, so the failure modes
 * are asymmetric: presenting a warning as a blocker sends someone to configure
 * GitHub before they have seen anything work, and presenting a blocker as fine
 * sends them to debug a dispatch error with no idea which of four things is
 * missing.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ReadinessReport } from '@/api/setup';

const readiness = vi.fn();
vi.mock('@/hooks/useSetupReadiness', () => ({ useSetupReadiness: () => readiness() }));

import { SetupChecklist } from './SetupChecklist';

const report = (over: Partial<ReadinessReport> = {}): ReadinessReport => ({
  canRunAgents: true,
  checks: [
    { id: 'model', label: 'Model configured', status: 'ready', detail: 'LOCAL · qwen' },
    { id: 'agent', label: 'Agent provisioned', status: 'ready', detail: '1 agent available.' },
    { id: 'repo', label: 'Project has a repository', status: 'ready', detail: '1 of 1 connected.' },
    { id: 'sandbox', label: 'Sandbox mode chosen', status: 'ready', detail: 'Container isolation' },
  ],
  ...over,
});

const loaded = (data: ReadinessReport) => readiness.mockReturnValue({ data, isLoading: false, isError: false });

beforeEach(() => readiness.mockReset());

describe('SetupChecklist', () => {
  it('disappears once everything is ready — onboarding aid, not furniture', () => {
    loaded(report());
    const { container } = render(<SetupChecklist />);
    expect(container).toBeEmptyDOMElement();
  });

  it('lists only what needs attention, not the items already done', () => {
    loaded(
      report({
        canRunAgents: false,
        checks: [
          { id: 'model', label: 'Model configured', status: 'blocked', detail: 'No model provider is configured.', fix: 'Set LUMEY_LOCAL_MODEL.' },
          { id: 'agent', label: 'Agent provisioned', status: 'ready', detail: '1 agent available.' },
        ],
      }),
    );
    render(<SetupChecklist />);
    expect(screen.getByText('Model configured')).toBeTruthy();
    expect(screen.queryByText('Agent provisioned')).toBeNull();
  });

  it('shows the fix, not just the problem', () => {
    // A checklist that says "not ready" without saying what to do has moved the
    // problem rather than solved it.
    loaded(
      report({
        canRunAgents: false,
        checks: [{ id: 'model', label: 'Model configured', status: 'blocked', detail: 'Nothing configured.', fix: 'Set LUMEY_LOCAL_MODEL.' }],
      }),
    );
    render(<SetupChecklist />);
    expect(screen.getByText(/Set LUMEY_LOCAL_MODEL/)).toBeTruthy();
  });

  it('distinguishes a warning from a blocker in its heading', () => {
    loaded(
      report({
        canRunAgents: true,
        checks: [{ id: 'sandbox', label: 'Sandbox mode chosen', status: 'warning', detail: 'Worktree sandbox.', fix: 'Set container mode.' }],
      }),
    );
    render(<SetupChecklist />);
    // Warnings must not read as "you cannot run" — that would push a first-time
    // evaluator into configuration they do not need yet.
    expect(screen.getByText(/Agents can run/i)).toBeTruthy();
    expect(screen.getByText(/Nothing here blocks a run/i)).toBeTruthy();
  });

  it('says setup is unfinished when something genuinely blocks', () => {
    loaded(
      report({
        canRunAgents: false,
        checks: [{ id: 'agent', label: 'Agent provisioned', status: 'blocked', detail: 'No agent user.', fix: 'Mint one.' }],
      }),
    );
    render(<SetupChecklist />);
    expect(screen.getByText(/Finish setup/i)).toBeTruthy();
  });

  it('carries status in text, not colour alone', () => {
    loaded(
      report({
        canRunAgents: false,
        checks: [{ id: 'agent', label: 'Agent provisioned', status: 'blocked', detail: 'No agent user.', fix: 'Mint one.' }],
      }),
    );
    render(<SetupChecklist />);
    // The icon is aria-hidden, so this word is what a screen reader announces.
    expect(screen.getByText('blocked')).toBeTruthy();
  });

  it('says nothing while loading, or if the check itself failed', () => {
    // A broken readiness endpoint must not present as "your setup is broken" —
    // that would be the checklist inventing a diagnosis it does not have.
    readiness.mockReturnValue({ data: undefined, isLoading: true, isError: false });
    expect(render(<SetupChecklist />).container).toBeEmptyDOMElement();

    readiness.mockReturnValue({ data: undefined, isLoading: false, isError: true });
    expect(render(<SetupChecklist />).container).toBeEmptyDOMElement();
  });
});

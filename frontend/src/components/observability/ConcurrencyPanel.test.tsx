/**
 * Live-contention panel — the in-product view of /observability/concurrency.
 * Operator-critical: it's the difference between "check Grafana / curl the API"
 * and "an admin can see what's fenced right now." These pin that the snapshot's
 * cap/saturation/circuit signals actually surface.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ConcurrencySnapshot } from '@/api/observability';

const snapshot = vi.fn();
vi.mock('@/hooks/useObservability', () => ({
  useConcurrencySnapshot: () => snapshot(),
}));

import { ConcurrencyPanel } from './ConcurrencyPanel';

const SNAP: ConcurrencySnapshot = {
  org: { active: 4, queued: 3, maxConcurrentRuns: 5, atOrgCap: false },
  projects: [
    { projectId: 'a', projectName: 'Alpha', active: 2, queued: 3, maxConcurrentRuns: 2, atProjectCap: true },
    { projectId: 'b', projectName: 'Beta', active: 2, queued: 0, maxConcurrentRuns: null, atProjectCap: false },
  ],
  providers: [
    { kind: 'FRONTIER', inflight: 4, queued: 1, maxConcurrent: 4, circuit: 'closed', saturated: true },
    { kind: 'LOCAL', inflight: 0, queued: 0, maxConcurrent: null, circuit: 'open', saturated: false },
  ],
};

describe('ConcurrencyPanel', () => {
  it('renders per-project active/queued, cap fences, and provider pressure', () => {
    snapshot.mockReturnValue({ data: SNAP, isLoading: false });
    render(<ConcurrencyPanel />);

    // Projects surface with names; the capped one shows an "at cap" fence.
    expect(screen.getByText('Alpha')).toBeInTheDocument();
    expect(screen.getByText('Beta')).toBeInTheDocument();
    expect(screen.getByText(/at cap/i)).toBeInTheDocument();

    // Provider pressure: a saturated FRONTIER and an OPEN circuit on LOCAL.
    expect(screen.getByText('FRONTIER')).toBeInTheDocument();
    expect(screen.getByText(/saturated/i)).toBeInTheDocument();
    expect(screen.getByText(/circuit open/i)).toBeInTheDocument();
  });

  it('shows empty states when nothing is contending', () => {
    snapshot.mockReturnValue({
      data: { org: { active: 0, queued: 0, maxConcurrentRuns: null, atOrgCap: false }, projects: [], providers: [] },
      isLoading: false,
    });
    render(<ConcurrencyPanel />);
    expect(screen.getByText(/no active or queued runs/i)).toBeInTheDocument();
    expect(screen.getByText(/no provider traffic yet/i)).toBeInTheDocument();
  });

  it('renders a loading skeleton before data arrives', () => {
    snapshot.mockReturnValue({ data: undefined, isLoading: true });
    const { container } = render(<ConcurrencyPanel />);
    expect(container.querySelector('.animate-pulse')).toBeTruthy();
  });
});

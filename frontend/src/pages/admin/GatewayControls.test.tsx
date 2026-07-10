/**
 * Operator-critical Gateway controls — regression tests for the two enterprise
 * knobs the admin UI exposes (PR #20): strict routing on a route policy, and a
 * per-provider concurrency cap. Both are wiring between a form control and the
 * exact payload sent to the backend; a silent break here means an operator sets
 * a control that never reaches the server. These pin that the payload carries
 * the field.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// Capture the create-policy mutation arg without a real network/query layer.
const createSpy = vi.fn().mockResolvedValue({});
vi.mock('@/hooks/useGateway', () => ({
  useCreateRoutePolicy: () => ({ mutateAsync: createSpy, isPending: false }),
}));

// Real react-query useMutation runs the provider save through this mock.
const saveSpy = vi.fn().mockResolvedValue({});
vi.mock('@/api/gateway', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  saveProviderConnection: (...args: unknown[]) => saveSpy(...args),
  deleteProviderConnection: vi.fn().mockResolvedValue(undefined),
}));

import { PolicyForm, ProviderConnectionCard } from './GatewayPage';

const wrap = (ui: React.ReactElement) => {
  const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
};

beforeEach(() => { createSpy.mockClear(); saveSpy.mockClear(); });

describe('PolicyForm — strict routing', () => {
  it('sends fallbackRules.strict=true only when the Strict routing box is checked', async () => {
    wrap(<PolicyForm onDone={() => {}} />);
    fireEvent.change(screen.getByPlaceholderText(/Name/i), { target: { value: 'sovereign-only' } });
    fireEvent.click(screen.getByRole('checkbox')); // the Strict routing toggle
    fireEvent.click(screen.getByRole('button', { name: /create/i }));

    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({ fallbackRules: { strict: true } }));
  });

  it('omits fallbackRules when Strict routing is left unchecked (no silent default)', async () => {
    wrap(<PolicyForm onDone={() => {}} />);
    fireEvent.change(screen.getByPlaceholderText(/Name/i), { target: { value: 'default-policy' } });
    fireEvent.click(screen.getByRole('button', { name: /create/i }));

    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    expect(createSpy.mock.calls[0][0]).not.toHaveProperty('fallbackRules');
  });
});

describe('ProviderConnectionCard — concurrency cap', () => {
  it('sends the typed max-concurrent-requests value on save', async () => {
    wrap(<ProviderConnectionCard kind="FRONTIER" readOnly={false} />);
    fireEvent.change(screen.getByPlaceholderText(/model ·/i), { target: { value: 'claude-sonnet-4-6' } });
    fireEvent.change(screen.getByPlaceholderText(/max concurrent requests/i), { target: { value: '4' } });
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));

    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
    expect(saveSpy).toHaveBeenCalledWith('FRONTIER', expect.objectContaining({ maxConcurrentRequests: 4 }));
  });

  it('sends null (unlimited) when the cap is left blank', async () => {
    wrap(<ProviderConnectionCard kind="FRONTIER" readOnly={false} />);
    fireEvent.change(screen.getByPlaceholderText(/model ·/i), { target: { value: 'claude-sonnet-4-6' } });
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));

    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
    expect(saveSpy).toHaveBeenCalledWith('FRONTIER', expect.objectContaining({ maxConcurrentRequests: null }));
  });
});

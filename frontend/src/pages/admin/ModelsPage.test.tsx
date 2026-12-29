/** The switch that decides whether code may leave the network, and what the check tells you. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const api = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), role: 'SUPER_ADMIN' }));
vi.mock('@/api/gateway', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getApiFallback: api.get, setApiFallback: api.set }));
vi.mock('@/stores/authStore', () => ({ useAuthStore: (pick: (s: unknown) => unknown) => pick({ user: { role: api.role } }) }));

import { ApiFallbackCard, Readiness } from './ModelsPage';

const show = (configured = true) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ApiFallbackCard hosted={{ id: 'frontier', kind: 'FRONTIER', label: 'x', model: 'm', endpoint: null, requiresKey: true, configured, isDefault: false }} />
    </QueryClientProvider>,
  );

beforeEach(() => {
  api.role = 'SUPER_ADMIN';
  api.get.mockReset().mockResolvedValue('off');
  api.set.mockReset().mockImplementation(async (m: string) => m);
});

describe('ApiFallbackCard', () => {
  it('shows the saved choice and sends a new one', async () => {
    show();
    await waitFor(() => expect(screen.getByRole('radio', { name: /Stay local/ })).toBeChecked());
    fireEvent.click(screen.getByRole('radio', { name: /Ask me first/ }));
    await waitFor(() => expect(api.set.mock.calls[0][0]).toBe('ask'));
    await waitFor(() => expect(screen.getByRole('radio', { name: /Ask me first/ })).toBeChecked());
  });

  it('goes back to the saved choice when saving fails', async () => {
    api.set.mockRejectedValue(new Error('no'));
    show();
    await waitFor(() => expect(screen.getByRole('radio', { name: /Stay local/ })).toBeChecked());
    fireEvent.click(screen.getByRole('radio', { name: /Move by itself/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('has not changed');
    expect(screen.getByRole('radio', { name: /Stay local/ })).toBeChecked();
  });

  it('is read-only for everyone but a super admin', async () => {
    api.role = 'ADMIN';
    show();
    await waitFor(() => expect(screen.getByRole('radio', { name: /Stay local/ })).toBeChecked());
    expect(screen.getByRole('radio', { name: /Ask me first/ })).toBeDisabled();
  });

  it('says so when there is no hosted model to move to', async () => {
    api.get.mockResolvedValue('ask');
    show(false);
    expect(await screen.findByText(/No hosted model is set up yet/)).toBeInTheDocument();
  });
});

it('Readiness shows the facts and the warnings', () => {
  render(<Readiness readiness={{ contextWindow: 32768, promptTokens: 24576, modelMax: 1048576, supportsTools: true, gpuPercent: 40, warnings: ['Only 40% fits.'] }} />);
  expect(screen.getByText(/32,768 token context .*can use tools .*40% in graphics memory/)).toBeInTheDocument();
  expect(screen.getByText('Only 40% fits.')).toBeInTheDocument();
});

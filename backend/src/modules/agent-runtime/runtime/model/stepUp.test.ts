import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ mode: vi.fn(), budget: vi.fn(), policies: vi.fn(), connect: vi.fn(), env: vi.fn() }));
vi.mock('../../../../services/apiFallback.service', () => ({ getApiFallbackMode: mocks.mode }));
vi.mock('../../../../services/gatewayBudget.service', () => ({ checkFrontierBudget: mocks.budget }));
vi.mock('../../../../services/modelProviderConfig.service', () => ({ envWithOrgProviders: mocks.env, extraConnections: async () => [] }));
vi.mock('../../../../services/gatewayLimit.service', () => ({ hostedSpendProblem: async () => null }));
vi.mock('../../../../config/database', () => ({ default: { modelRoutePolicy: { findMany: mocks.policies } } }));
vi.mock('./factory', () => ({ connectModel: mocks.connect, servedFor: () => ({}) }));

import { resolveStepUp } from './stepUp';

const HOSTED = { LUMEY_FRONTIER_URL: 'https://api.example.com/v1', LUMEY_FRONTIER_MODEL: 'big', LUMEY_FRONTIER_API_KEY: 'k' };
const ctx = { organizationId: 'o', runId: 'r', agentId: 'a', labels: [] as string[] };

beforeEach(() => {
  mocks.mode.mockResolvedValue('auto');
  mocks.budget.mockResolvedValue({ allowed: true });
  mocks.policies.mockResolvedValue([]);
  mocks.env.mockResolvedValue(HOSTED);
  mocks.connect.mockReset().mockResolvedValue({ model: 'big' });
});

describe('resolveStepUp', () => {
  it('offers the hosted model when the organization allows it', async () => {
    const offer = await resolveStepUp(ctx, 'LOCAL');
    expect(offer).toMatchObject({ ask: false });
    expect(offer!.label).toContain('big at ');
    await offer!.connect();
    expect(mocks.connect).toHaveBeenCalledWith('FRONTIER', 'big', HOSTED, expect.objectContaining({ decision: expect.objectContaining({ source: 'step-up' }) }));
  });

  it('asks first in ask mode', async () => {
    mocks.mode.mockResolvedValue('ask');
    expect((await resolveStepUp(ctx, 'LOCAL'))!.ask).toBe(true);
  });

  it.each([
    ['it is off', () => mocks.mode.mockResolvedValue('off')],
    ['no hosted model is set up', () => mocks.env.mockResolvedValue({})],
    ['the spend limit is reached', () => mocks.budget.mockResolvedValue({ allowed: false })],
    ['the setting cannot be read', () => mocks.mode.mockRejectedValue(new Error('db'))],
    ['the policies cannot be read', () => mocks.policies.mockRejectedValue(new Error('db'))],
    ['a strict policy keeps the run local', () => mocks.policies.mockResolvedValue([{ matchRules: {}, orderedTargets: [{ kind: 'LOCAL' }], fallbackRules: { strict: true } }])],
  ])('stays local when %s', async (_why, arrange) => {
    arrange();
    expect(await resolveStepUp(ctx, 'LOCAL')).toBeNull();
  });

  it('stays local for a private task, and when already on the hosted model', async () => {
    expect(await resolveStepUp({ ...ctx, labels: ['privacy:restricted'] }, 'LOCAL')).toBeNull();
    expect(await resolveStepUp({ ...ctx, labels: ['Privacy:Internal'] }, 'LOCAL')).toBeNull();
    expect(await resolveStepUp({ ...ctx, labels: ['privacy:public'] }, 'LOCAL')).not.toBeNull();
    expect(await resolveStepUp(ctx, 'FRONTIER')).toBeNull();
  });

  it('checks the spend limit again at the moment of moving', async () => {
    const offer = await resolveStepUp(ctx, 'LOCAL');
    mocks.budget.mockResolvedValue({ allowed: false, reason: 'limit reached' });
    await expect(offer!.connect()).rejects.toThrow('limit reached');
    expect(mocks.connect).not.toHaveBeenCalled();
  });
});

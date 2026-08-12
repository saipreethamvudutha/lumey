/**
 * The setup checklist is the first thing a new deployment sees, so its failure
 * modes are asymmetric:
 *
 *   - saying "ready" when a run would fail sends someone to debug a dispatch
 *     error with no idea which of four things is missing — the exact problem
 *     the checklist exists to remove;
 *   - saying "blocked" when a run would work sends them to configure GitHub
 *     before they have seen the product do anything.
 *
 * These pin both directions, and pin that every failing check names a fix.
 */
import { describe, it, expect } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { checkModel, checkAgent, checkRepo, checkSandbox, getSetupReadiness } from './setupReadiness.service';

const LOCAL = { LUMEY_LOCAL_MODEL: 'qwen2.5-coder:14b' } as NodeJS.ProcessEnv;

/** A prisma stand-in whose counts are whatever the test says they are. */
const fakePrisma = (counts: { agents?: number; projects?: number; withRepo?: number }) =>
  ({
    user: { count: async () => counts.agents ?? 0 },
    project: {
      count: async (args: { where?: { githubIntegration?: unknown } }) =>
        args?.where?.githubIntegration ? (counts.withRepo ?? 0) : (counts.projects ?? 0),
    },
  }) as unknown as PrismaClient;

describe('model', () => {
  it('blocks when nothing is configured, and says what to set', () => {
    const c = checkModel({} as NodeJS.ProcessEnv);
    expect(c.status).toBe('blocked');
    expect(c.fix).toMatch(/LUMEY_LOCAL_MODEL|LUMEY_FRONTIER_URL/);
  });

  it('names the half-configured tier rather than saying "nothing configured"', () => {
    // A frontier tier with a model but no key looks configured from a distance
    // and fails at dispatch. "You set a model but no API key" is actionable;
    // "no model configured" sends someone to re-set what they already set.
    const c = checkModel({ LUMEY_FRONTIER_MODEL: 'gpt-4o' } as NodeJS.ProcessEnv);
    expect(c.status).toBe('blocked');
    expect(c.detail).toMatch(/FRONTIER/);
    expect(c.detail).toMatch(/URL or API key/);
  });

  it('reports the tier that would actually serve a run', () => {
    const c = checkModel(LOCAL);
    expect(c.status).toBe('ready');
    expect(c.detail).toContain('qwen2.5-coder:14b');
  });
});

describe('agent', () => {
  it('blocks with no agent user', async () => {
    const c = await checkAgent(fakePrisma({ agents: 0 }), 'org1');
    expect(c.status).toBe('blocked');
    expect(c.fix).toBeTruthy();
  });

  it('is ready once one exists', async () => {
    expect((await checkAgent(fakePrisma({ agents: 2 }), 'org1')).status).toBe('ready');
  });
});

describe('repo', () => {
  // The judgement call that matters most in this file. A run with no repo still
  // works — it uses a throwaway workspace — and that is the zero-configuration
  // path a first-time evaluator should be able to walk. Blocking here would be
  // false AND would push them into GitHub setup before seeing anything work.
  it('warns rather than blocks when no project has a repo', async () => {
    const c = await checkRepo(fakePrisma({ projects: 3, withRepo: 0 }), 'org1');
    expect(c.status).toBe('warning');
    expect(c.detail).toMatch(/throwaway workspace/);
  });

  it('warns when there are no projects at all', async () => {
    expect((await checkRepo(fakePrisma({ projects: 0 }), 'org1')).status).toBe('warning');
  });

  it('is ready when at least one is connected', async () => {
    const c = await checkRepo(fakePrisma({ projects: 3, withRepo: 1 }), 'org1');
    expect(c.status).toBe('ready');
    expect(c.detail).toBe('1 of 3 projects connected.');
  });
});

describe('sandbox', () => {
  it('warns on the worktree default, and says plainly what it does not contain', async () => {
    const c = checkSandbox({} as NodeJS.ProcessEnv);
    expect(c.status).toBe('warning');
    // A deployment running untrusted work should learn this here, not from an
    // incident.
    expect(c.detail).toMatch(/bash runs on the host/);
  });

  it('is ready in container mode, and names the image', () => {
    const c = checkSandbox({ LUMEY_SANDBOX_MODE: 'container', LUMEY_SANDBOX_IMAGE: 'lumey-sandbox:node20' } as NodeJS.ProcessEnv);
    expect(c.status).toBe('ready');
    expect(c.detail).toContain('lumey-sandbox:node20');
  });

  it('blocks when container mode is requested but incomplete', () => {
    // `containerConfigFromEnv` throws here by design — the runtime fails closed
    // rather than silently downgrading isolation. A run would refuse to start,
    // so the checklist must say so instead of reporting "worktree".
    const c = checkSandbox({ LUMEY_SANDBOX_MODE: 'container' } as NodeJS.ProcessEnv);
    expect(c.status).toBe('blocked');
    expect(c.fix).toMatch(/LUMEY_SANDBOX_IMAGE/);
  });
});

describe('the assembled report', () => {
  it('is runnable only when nothing is blocked', async () => {
    const ready = await getSetupReadiness(fakePrisma({ agents: 1, projects: 1, withRepo: 1 }), 'org1', LOCAL);
    expect(ready.canRunAgents).toBe(true);

    const noModel = await getSetupReadiness(fakePrisma({ agents: 1 }), 'org1', {} as NodeJS.ProcessEnv);
    expect(noModel.canRunAgents).toBe(false);
  });

  it('warnings alone never block — the zero-config path must stay open', async () => {
    // Worktree sandbox + no repo: both warn. A first-time evaluator with a
    // model and an agent can still run something, which is the whole point.
    const report = await getSetupReadiness(fakePrisma({ agents: 1, projects: 0 }), 'org1', LOCAL);
    expect(report.checks.filter((c) => c.status === 'warning').length).toBeGreaterThan(0);
    expect(report.canRunAgents).toBe(true);
  });

  it('always returns all four checks, in a stable order', async () => {
    const report = await getSetupReadiness(fakePrisma({}), 'org1', LOCAL);
    expect(report.checks.map((c) => c.id)).toEqual(['model', 'agent', 'repo', 'sandbox']);
  });

  it('every non-ready check offers a fix', async () => {
    // A checklist that says "not ready" without saying what to do has moved the
    // problem rather than solved it.
    const report = await getSetupReadiness(fakePrisma({}), 'org1', {} as NodeJS.ProcessEnv);
    for (const c of report.checks) {
      if (c.status !== 'ready') expect(c.fix, `${c.id} has no fix`).toBeTruthy();
    }
  });
});

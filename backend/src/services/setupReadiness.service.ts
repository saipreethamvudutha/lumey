/**
 * Setup readiness — "is this deployment able to run an agent yet, and if not,
 * what exactly is missing?"
 *
 * Getting one agent to do one piece of work currently requires several
 * discoveries that appear in no onboarding path: a model has to be configured,
 * an agent user has to exist, the project needs a repo, and a sandbox mode has
 * to be chosen. Each is invisible until a run fails for a reason that does not
 * name it.
 *
 * Every check answers three things, because a checklist that only says "not
 * ready" moves the problem rather than solving it:
 *
 *   - **status**  — ready / blocked / warning, machine-readable
 *   - **detail**  — what is true right now, in a sentence
 *   - **fix**     — the specific next action, not "configure the model"
 *
 * Deliberately READ-ONLY. It reports; it does not repair. A setup endpoint that
 * writes config is a setup endpoint that can break a working deployment, and
 * the repairs differ per environment (env file, secret manager, Helm values).
 */
import type { PrismaClient } from '@prisma/client';
import { listModelProviders } from '../modules/agent-runtime/runtime/model/modelProviders';
import { containerConfigFromEnv } from '../modules/agent-runtime/runtime/sandbox/containerSandbox';

export type ReadinessStatus = 'ready' | 'warning' | 'blocked';

export interface ReadinessCheck {
  /** Stable id — the UI keys its copy and its fix links off this, not the prose. */
  readonly id: 'model' | 'agent' | 'repo' | 'sandbox';
  readonly label: string;
  readonly status: ReadinessStatus;
  /** What is true right now. */
  readonly detail: string;
  /** The next action, when there is one. */
  readonly fix?: string;
}

export interface ReadinessReport {
  /** Can a run be dispatched at all? False when any check is `blocked`. */
  readonly canRunAgents: boolean;
  readonly checks: readonly ReadinessCheck[];
}

/**
 * A model must be configured or nothing can run at all.
 *
 * Reports the tier that would actually serve a run rather than "some provider
 * exists" — a deployment with a half-configured frontier tier (URL but no key)
 * looks configured from a distance and fails at dispatch.
 */
export function checkModel(env: NodeJS.ProcessEnv = process.env): ReadinessCheck {
  const providers = listModelProviders(env);
  const configured = providers.filter((p) => p.configured);
  const selected = configured.find((p) => p.isDefault) ?? configured[0];

  if (!selected) {
    const partial = providers.filter((p) => p.model && !p.configured);
    return {
      id: 'model',
      label: 'Model configured',
      status: 'blocked',
      detail: partial.length
        ? `${partial[0].kind} names a model but is missing its URL or API key.`
        : 'No model provider is configured, so no agent can run.',
      fix: 'Set LUMEY_LOCAL_MODEL for a local model, or LUMEY_FRONTIER_URL + LUMEY_FRONTIER_MODEL + LUMEY_FRONTIER_API_KEY for a hosted one.',
    };
  }

  return {
    id: 'model',
    label: 'Model configured',
    status: 'ready',
    detail: `${selected.kind} · ${selected.model}${selected.endpoint ? ` · ${selected.endpoint}` : ''}`,
  };
}

/**
 * An agent user must exist for a run to be attributed to anyone.
 *
 * Scoped to the caller's organisation: a shared deployment where another org
 * has agents tells this org nothing.
 */
export async function checkAgent(prisma: PrismaClient, organizationId: string): Promise<ReadinessCheck> {
  // Agents are identified by `userType`, not by role — role still drives RBAC
  // for them, so filtering on a role would have counted humans too.
  const count = await prisma.user.count({ where: { organizationId, userType: 'AGENT' } });
  if (count === 0) {
    return {
      id: 'agent',
      label: 'Agent provisioned',
      status: 'blocked',
      detail: 'This organisation has no agent user, so a run has nobody to attribute work to.',
      fix: 'Mint an agent user (Super Admin → Team → New agent).',
    };
  }
  return {
    id: 'agent',
    label: 'Agent provisioned',
    status: 'ready',
    detail: `${count} agent${count === 1 ? '' : 's'} available.`,
  };
}

/**
 * A repo is what makes a run real work rather than a demo.
 *
 * A WARNING, not a blocker: runs without a repo still execute against a
 * throwaway workspace, which is exactly the zero-configuration path a first-time
 * evaluator should be able to take. Calling it blocked would be false, and
 * would push someone into GitHub setup before they have seen the product work.
 */
export async function checkRepo(prisma: PrismaClient, organizationId: string): Promise<ReadinessCheck> {
  const [withRepo, total] = await Promise.all([
    // The repo lives on the ProjectGitHubIntegration relation — the same
    // source `resolveRunRepoConfig` reads when it builds a run's workspace,
    // so this reports what a run would actually find.
    prisma.project.count({ where: { organizationId, githubIntegration: { isNot: null } } }),
    prisma.project.count({ where: { organizationId } }),
  ]);

  if (total === 0) {
    return {
      id: 'repo',
      label: 'Project has a repository',
      status: 'warning',
      detail: 'No projects yet.',
      fix: 'Create a project, then connect its repository to have agents work on real code.',
    };
  }
  if (withRepo === 0) {
    return {
      id: 'repo',
      label: 'Project has a repository',
      status: 'warning',
      detail: `None of your ${total} project${total === 1 ? '' : 's'} has a repository connected — runs will use a throwaway workspace.`,
      fix: 'Connect a repository in Project → Settings to have agents work on real code.',
    };
  }
  return {
    id: 'repo',
    label: 'Project has a repository',
    status: 'ready',
    detail: `${withRepo} of ${total} project${total === 1 ? '' : 's'} connected.`,
  };
}

/**
 * Which sandbox is actually in force.
 *
 * A warning rather than a blocker when it is the worktree sandbox, because that
 * is the documented default and the right posture for trusted local dev. But it
 * is stated plainly: the worktree sandbox contains file tools only, and `bash`
 * runs as the logged-in user on the host. A deployment running untrusted work
 * should know that before it finds out.
 */
export function checkSandbox(env: NodeJS.ProcessEnv = process.env): ReadinessCheck {
  let container: ReturnType<typeof containerConfigFromEnv>;
  try {
    container = containerConfigFromEnv(env);
  } catch (err) {
    // containerConfigFromEnv throws when container mode is requested but
    // incompletely configured — fail-closed by design, so a run would refuse
    // to start. That is a blocker, and saying so here beats discovering it at
    // dispatch.
    return {
      id: 'sandbox',
      label: 'Sandbox mode chosen',
      status: 'blocked',
      detail: err instanceof Error ? err.message : 'Container mode is misconfigured.',
      fix: 'Set LUMEY_SANDBOX_IMAGE to the image agent commands should run inside, or unset LUMEY_SANDBOX_MODE to use the worktree sandbox.',
    };
  }

  if (container) {
    return {
      id: 'sandbox',
      label: 'Sandbox mode chosen',
      status: 'ready',
      detail: `Container isolation · ${container.image} · network=${container.network}`,
    };
  }
  return {
    id: 'sandbox',
    label: 'Sandbox mode chosen',
    status: 'warning',
    detail:
      'Worktree sandbox: file tools are path-contained, but bash runs on the host as this server’s user. Fine for trusted local work.',
    fix: 'For untrusted work set LUMEY_SANDBOX_MODE=container and LUMEY_SANDBOX_IMAGE.',
  };
}

/** Assemble the report. Blocked anywhere ⇒ agents cannot run. */
export async function getSetupReadiness(
  prisma: PrismaClient,
  organizationId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ReadinessReport> {
  const [agent, repo] = await Promise.all([checkAgent(prisma, organizationId), checkRepo(prisma, organizationId)]);
  const checks = [checkModel(env), agent, repo, checkSandbox(env)];
  return { canRunAgents: !checks.some((c) => c.status === 'blocked'), checks };
}

/**
 * The real `github` GitProvider — pushes the run branch and opens a pull request
 * via the GitHub REST API (raw fetch, no Octokit dependency). Same seam as the
 * reference simulator: the runtime above never knows which provider ran.
 *
 * Auth is a token passed in (the project's GitHub integration is webhook-inbound
 * only and stores no token, so the deployment supplies one — a GitHub App
 * installation token in production, or a PAT for local use). The token is used
 * for the push and the API call, both made by the platform outside the agent's
 * sandbox, and is redacted from any surfaced git output.
 */
import type { ExecResult } from '../sandbox/sandbox';
import type { GitProvider, PullRequestInput, PullRequestRef } from './gitProvider';
import type { PushInput } from './hostGit';

export interface GitHubProviderConfig {
  /** Push a branch from the platform side (the sandbox's `pushBranch`). */
  readonly push: (input: PushInput) => Promise<Pick<ExecResult, 'stdout' | 'stderr' | 'exitCode'>>;
  readonly token: string;
  readonly owner: string;
  readonly repo: string;
  /** Default `https://api.github.com`. */
  readonly apiBaseUrl?: string;
  /** Default `github.com` (override for GitHub Enterprise). */
  readonly gitHost?: string;
  readonly fetchImpl?: typeof fetch;
}

function truncate(s: string, n = 300): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

export function createGitHubProvider(cfg: GitHubProviderConfig): GitProvider {
  if (!cfg.token) throw new Error('createGitHubProvider: token is required');
  if (!cfg.owner || !cfg.repo) throw new Error('createGitHubProvider: owner and repo are required');
  const apiBase = (cfg.apiBaseUrl ?? 'https://api.github.com').replace(/\/$/, '');
  const gitHost = cfg.gitHost ?? 'github.com';
  const fetchImpl = cfg.fetchImpl ?? globalThis.fetch;
  const basic = Buffer.from(`x-access-token:${cfg.token}`).toString('base64');
  const redact = (s: string): string => s.split(cfg.token).join('***').split(basic).join('***');

  return {
    id: 'github',
    async openPullRequest(input: PullRequestInput): Promise<PullRequestRef> {
      // 1. push the run branch. The credential is a header, never in the URL.
      const push = await cfg.push({
        branch: input.branch,
        remoteUrl: `https://${gitHost}/${cfg.owner}/${cfg.repo}.git`,
        authHeader: `Authorization: Basic ${basic}`,
      });
      if (push.exitCode !== 0) {
        throw new Error(`git push failed: ${truncate(redact(push.stderr || push.stdout))}`);
      }

      // 2. open the PR via the REST API.
      const res = await fetchImpl(`${apiBase}/repos/${cfg.owner}/${cfg.repo}/pulls`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${cfg.token}`,
          accept: 'application/vnd.github+json',
          'content-type': 'application/json',
          'user-agent': 'lumey-agent-runtime',
        },
        body: JSON.stringify({ title: input.title, head: input.branch, base: input.base, body: input.body }),
      });
      if (!res.ok) {
        // 422 "A pull request already exists" — the loop's re-engagement path
        // instructs the agent to "update the pull request", and the push above
        // already landed the revision on the existing PR. Look it up and
        // return it so the tool reads as success instead of a phantom failure
        // the agent burns turns retrying.
        if (res.status === 422) {
          const existing = await fetchImpl(
            `${apiBase}/repos/${cfg.owner}/${cfg.repo}/pulls?head=${encodeURIComponent(`${cfg.owner}:${input.branch}`)}&state=open`,
            {
              headers: {
                authorization: `Bearer ${cfg.token}`,
                accept: 'application/vnd.github+json',
                'user-agent': 'lumey-agent-runtime',
              },
            },
          ).catch(() => null);
          if (existing?.ok) {
            const list = (await existing.json().catch(() => [])) as { number?: number; html_url?: string }[];
            const pr = list[0];
            if (pr && typeof pr.number === 'number' && typeof pr.html_url === 'string') {
              return {
                externalId: `${cfg.owner}/${cfg.repo}#${pr.number}`,
                url: pr.html_url,
                number: pr.number,
                branch: input.branch,
              };
            }
          }
        }
        const text = await res.text().catch(() => '');
        throw new Error(`GitHub PR create failed (${res.status}): ${truncate(redact(text))}`);
      }
      const json = (await res.json()) as { number?: number; html_url?: string };
      if (typeof json.number !== 'number' || typeof json.html_url !== 'string') {
        throw new Error('GitHub PR create returned an unexpected payload');
      }
      return {
        externalId: `${cfg.owner}/${cfg.repo}#${json.number}`,
        url: json.html_url,
        number: json.number,
        branch: input.branch,
      };
    },
  };
}

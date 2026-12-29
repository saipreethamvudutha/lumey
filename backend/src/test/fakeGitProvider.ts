/** Test only: opens no pull request, returns a stable made-up one. */
import type { GitProvider, PullRequestInput, PullRequestRef } from '../modules/agent-runtime/runtime/git/gitProvider';

/** Deterministic small number from a string, so the same branch → same PR ref. */
function stableNumber(seed: string): number {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) % 1_000_000;
  return (h % 999) + 1;
}

export const fakeGitProvider: GitProvider = {
  id: 'fake',
  async openPullRequest(input: PullRequestInput): Promise<PullRequestRef> {
    const n = stableNumber(input.branch);
    return {
      externalId: `local/sandbox#${n}`,
      url: `https://lumey.local/pull/${n}`,
      number: n,
      branch: input.branch,
    };
  },
};

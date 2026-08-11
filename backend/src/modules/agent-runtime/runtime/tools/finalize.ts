/**
 * Finalize tools — the run-completing actions: verify the work (`run_tests`) and
 * prepare it for review (`git_commit` onto a per-run branch). They're separate
 * from the always-on coding tools (`builtins.ts`) because they're *run-scoped*:
 * the commit lands on a branch named for the run, and the test command comes
 * from deployment config. The native adapter binds them per run.
 *
 * Like every tool, failures are data: a failing test suite, an empty commit, or
 * a non-git workspace returns an `ok:false` result the agent reads — not a crash.
 */
import { z } from 'zod';
import {
  type CommandGuardrailPolicy,
  DEFAULT_ALLOWED_BINARIES,
  checkCommand,
} from './guardrails';
import type { GitProvider, PullRequestInput, PullRequestRef } from '../git/gitProvider';
import type { ToolContext, ToolDefinition, ToolOutput } from './types';

export interface RunTestsOptions {
  /** Default test command when the model doesn't override it. */
  readonly command?: string;
  /** Kill the suite after this many ms. Default 300_000. */
  readonly timeoutMs?: number;
  /** Guardrail policy for the (model-overridable) command. */
  readonly policy?: CommandGuardrailPolicy;
}

/** Run the project test suite (or a given command) and report pass/fail. */
export function createRunTestsTool(opts: RunTestsOptions = {}): ToolDefinition<{ command?: string }> {
  const fallback = opts.command || 'npm test';
  const policy = opts.policy ?? { allowedBinaries: DEFAULT_ALLOWED_BINARIES };
  return {
    name: 'run_tests',
    description: 'Run the project test suite (or a given command) and report pass/fail with output.',
    mutates: false,
    schema: z.object({ command: z.string().describe('Override the test command.').optional() }),
    async handler({ command }, { sandbox, signal }: ToolContext): Promise<ToolOutput> {
      const cmd = command || fallback;
      const decision = checkCommand(cmd, policy);
      if (!decision.allowed) throw new Error(decision.reason ?? 'test command blocked by guardrail');
      const res = await sandbox.exec('bash', ['-c', cmd], { timeoutMs: opts.timeoutMs ?? 300_000, signal });
      const ok = res.exitCode === 0 && !res.timedOut;
      const head = ok ? 'PASS' : res.timedOut ? 'TIMEOUT' : `FAIL (exit ${res.exitCode})`;
      return {
        content: [head, res.stdout, res.stderr].filter(Boolean).join('\n').trim(),
        data: { ok, exitCode: res.exitCode, timedOut: res.timedOut },
      };
    },
  };
}

/**
 * Who a run's commits are authored by. Passed explicitly on every commit
 * (`git -c user.name=… -c user.email=… commit`) rather than left to ambient
 * config, for two reasons:
 *
 *   - **Correctness.** A sandboxed container has no `~/.gitconfig`, so git
 *     refuses to commit at all ("*** Please tell me who you are."). Ambient
 *     identity is not something an isolated run can rely on.
 *   - **Attribution.** Falling back to whatever `~/.gitconfig` happens to sit
 *     on the host would attribute an agent's commits to a human — silently, and
 *     differently per machine. For a platform whose premise is an auditable
 *     record of what an agent did, commit authorship must be deterministic and
 *     name the agent.
 */
export interface GitAuthor {
  readonly name: string;
  readonly email: string;
}

export interface GitCommitOptions {
  /** The per-run branch to commit onto (created/moved if needed). */
  readonly branch: string;
  /** Identity recorded as the commit's author + committer. */
  readonly author: GitAuthor;
  /** Server-side hook to record the commit on the run's SDLC graph (DB write). */
  readonly onCommitted?: (commit: { sha: string; message: string; branch: string }) => Promise<void>;
}

/** Stage all changes and commit them onto the run branch. */
export function createGitCommitTool(opts: GitCommitOptions): ToolDefinition<{ message: string }> {
  return {
    name: 'git_commit',
    description: 'Stage all changes and commit them on the run branch. Use when the work is complete and verified.',
    mutates: true,
    schema: z.object({ message: z.string().describe('Commit message.') }),
    async handler({ message }, { sandbox, signal }: ToolContext): Promise<ToolOutput> {
      const checkout = await sandbox.exec('git', ['checkout', '-B', opts.branch], { signal });
      if (checkout.exitCode !== 0) {
        return { content: `not a git workspace or branch error:\n${checkout.stderr.trim()}`, data: { ok: false } };
      }
      await sandbox.exec('git', ['add', '-A'], { signal });

      // Nothing staged has TWO meanings, and conflating them is why this tool
      // was only accidentally safe on replay: either the work is already
      // committed (a crash between the commit and its checkpoint, so the run
      // resumes and re-issues this call), or the agent asked to commit an
      // unchanged workspace. Git refuses both identically with "nothing to
      // commit", which the tool reported as `commit failed` — telling an agent
      // its completed work had failed, and inviting it to try again.
      const staged = await sandbox.exec('git', ['diff', '--cached', '--quiet'], { signal });
      if (staged.exitCode === 0) {
        const last = await sandbox.exec('git', ['log', '-1', '--format=%H%x00%B'], { signal });
        const [headSha = '', headBody = ''] = last.stdout.split('\0');
        // Compared trimmed, matching the metamorphic property that a commit's
        // meaning does not depend on surrounding whitespace — git strips it on
        // the way in, so an unstripped re-request must still match.
        if (last.exitCode === 0 && headBody.trim() === message.trim() && headSha.trim()) {
          const sha = headSha.trim();
          // Re-record deliberately: `recordRunCommit` upserts on (runId, sha),
          // so a replay REPAIRS a record lost in the same crash rather than
          // duplicating one.
          if (opts.onCommitted) await opts.onCommitted({ sha, message, branch: opts.branch });
          return {
            content: `Already committed on ${opts.branch} (${sha.slice(0, 9)}) — this exact commit is the current HEAD, so there is nothing further to commit.`,
            data: { ok: true, branch: opts.branch, sha, idempotent: true },
          };
        }
        return {
          content:
            'nothing to commit — the workspace has no changes since the last commit. Make an edit first, or move on to review.',
          data: { ok: false, reason: 'nothing-to-commit' },
        };
      }

      // `-c` (not `git config`) so the identity applies to THIS commit only and
      // nothing is written into the repo the agent shares with humans.
      const commit = await sandbox.exec(
        'git',
        [
          '-c', `user.name=${opts.author.name}`,
          '-c', `user.email=${opts.author.email}`,
          'commit', '-m', message,
        ],
        { signal },
      );
      if (commit.exitCode !== 0) {
        return { content: `commit failed:\n${[commit.stdout, commit.stderr].filter(Boolean).join('\n').trim()}`, data: { ok: false } };
      }
      const head = await sandbox.exec('git', ['rev-parse', 'HEAD'], { signal });
      const sha = head.stdout.trim();
      if (opts.onCommitted) await opts.onCommitted({ sha, message, branch: opts.branch });
      return { content: `Committed on ${opts.branch} (${sha.slice(0, 9)})`, data: { ok: true, branch: opts.branch, sha } };
    },
  };
}

export interface OpenPrOptions {
  /** The host that actually opens the PR (reference simulator / GitHub / …). */
  readonly provider: GitProvider;
  /** The run branch to open the PR from. */
  readonly branch: string;
  /** The branch to merge into. Default `main`. */
  readonly base?: string;
  /** Server-side hook to link the opened PR to its task (DB write). */
  readonly onOpened?: (ref: PullRequestRef, input: PullRequestInput) => Promise<void>;
  /**
   * Durable "have I already done this?" check, consulted BEFORE the provider.
   *
   * Opening a PR is at-least-once: the loop checkpoints a tool's result after
   * running it, so a crash in that window leaves the PR open on the forge with
   * nothing durable recording it. The resumed run reads a transcript containing
   * no PR and opens a second one — one task, two pull requests.
   *
   * The forge cannot deduplicate this for us (a second create is a legitimate
   * new PR), so the run has to. Omitted ⇒ no protection, which is correct for
   * callers with no durable store, but is genuinely at-least-once.
   */
  readonly findExisting?: () => Promise<PullRequestRef | null>;
}

/** Open a pull request for the run branch and request human review. */
export function createOpenPrTool(opts: OpenPrOptions): ToolDefinition<{ title: string; body?: string }> {
  const base = opts.base || 'main';
  return {
    name: 'open_pr',
    description: 'Open a pull request for the run branch and request human review. Use once the work is committed and tests pass.',
    mutates: true,
    schema: z.object({
      title: z.string().describe('Pull request title.'),
      body: z.string().describe('Pull request description.').optional(),
    }),
    async handler({ title, body }): Promise<ToolOutput> {
      // Idempotence first: a restart must not turn one task into two PRs.
      // Reported as a success, because from the agent's point of view the
      // outcome it asked for is true — and telling it the call failed would
      // invite a retry of the very thing being prevented.
      //
      // A check that CANNOT RUN is a different case and must not be read as
      // "no PR exists". Refuse the call instead: the error becomes data the
      // agent can react to and retry, and a duplicate pull request — outward
      // and un-sendable — never happens on the strength of a lookup that
      // failed.
      let existing: PullRequestRef | null | undefined;
      try {
        existing = await opts.findExisting?.();
      } catch (e) {
        throw new Error(
          `cannot confirm whether this run already opened a pull request (${e instanceof Error ? e.message : String(e)}) — not opening one. Retry, or check the task's linked PRs.`,
        );
      }
      if (existing) {
        return {
          content: `A pull request is already open for this run: ${existing.externalId} (${existing.url}). Not opening another.`,
          data: existing,
        };
      }
      const input: PullRequestInput = { branch: opts.branch, base, title, body: body ?? '' };
      const ref = await opts.provider.openPullRequest(input);
      if (opts.onOpened) await opts.onOpened(ref, input);
      return { content: `Opened PR ${ref.externalId} (${ref.url}) for ${ref.branch} → ${base}`, data: ref };
    },
  };
}

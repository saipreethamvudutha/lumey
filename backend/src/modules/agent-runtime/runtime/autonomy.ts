/**
 * Autonomy mode — how much an agent may do without a human, enforced in the
 * RUNTIME (not just the UI). A mode maps to a tool gate + an approval gate:
 *
 *   SUGGEST                read-only — analyze and propose; no changes at all.
 *   DRAFT                  may write/edit/test in the sandbox, but NOT commit or
 *                          open a PR (nothing outward, nothing on a branch).
 *   EXECUTE_WITH_APPROVAL  full toolset, but outward actions (open_pr) hold for a
 *                          human OK. This is the safe default.
 *   EXECUTE                full autonomy, no gates.
 *
 * This is the safety spine of the "autonomy per card" product: a SUGGEST card's
 * agent literally cannot write a file — the write tools are neither advertised
 * nor executed — so the mode is a real boundary, not a label.
 */
export type AutonomyMode = 'SUGGEST' | 'DRAFT' | 'EXECUTE_WITH_APPROVAL' | 'EXECUTE';

/** Tools that only read/observe — always allowed, even in SUGGEST. */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'list_dir',
  'grep',
  'ask_human', // asking a human is never a "change"
]);

/** Outward / branch-committing actions — denied in DRAFT. */
export const FINALIZE_TOOLS: ReadonlySet<string> = new Set(['git_commit', 'open_pr']);

export interface AutonomyGate {
  /** May the agent use this tool under the mode? */
  readonly toolAllowed: (toolName: string) => boolean;
  /** Which tools additionally require a human approval before running. */
  readonly approvalTools: ReadonlySet<string>;
}

/**
 * Resolve the tool + approval gates for a mode. `baseApprovalTools` is the
 * deployment's normal approval set (e.g. `open_pr`), applied only in the
 * EXECUTE_WITH_APPROVAL mode — SUGGEST/DRAFT can't reach those tools anyway, and
 * EXECUTE deliberately drops the gates.
 */
export function autonomyGate(mode: AutonomyMode, baseApprovalTools: ReadonlySet<string>): AutonomyGate {
  switch (mode) {
    case 'SUGGEST':
      return { toolAllowed: (t) => READ_ONLY_TOOLS.has(t), approvalTools: new Set() };
    case 'DRAFT':
      return { toolAllowed: (t) => !FINALIZE_TOOLS.has(t), approvalTools: new Set() };
    case 'EXECUTE':
      return { toolAllowed: () => true, approvalTools: new Set() };
    case 'EXECUTE_WITH_APPROVAL':
    default:
      return { toolAllowed: () => true, approvalTools: baseApprovalTools };
  }
}

/** A one-line, human-readable description of what a mode permits (for the trace/UI). */
export function describeAutonomy(mode: AutonomyMode): string {
  switch (mode) {
    case 'SUGGEST': return 'Suggest only — read-only analysis, no changes.';
    case 'DRAFT': return 'Draft — may edit and test, but not commit or open a PR.';
    case 'EXECUTE': return 'Execute — full autonomy, no approval gates.';
    case 'EXECUTE_WITH_APPROVAL':
    default: return 'Execute with approval — full toolset; outward actions need your OK.';
  }
}

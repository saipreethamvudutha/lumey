export const PRIORITIES = ['P0', 'P1', 'P2', 'P3'];

// Agent autonomy — the per-task trust level, enforced in the runtime. Order
// runs least → most autonomous. Labels + hints mirror the backend's
// describeAutonomy() so the UI and the run trace tell the same story.
export const AUTONOMY_ORDER = ['SUGGEST', 'DRAFT', 'EXECUTE_WITH_APPROVAL', 'EXECUTE'] as const;
export const AUTONOMY_LABELS: Record<string, string> = {
  SUGGEST: 'Suggest only',
  DRAFT: 'Draft (edit & test)',
  EXECUTE_WITH_APPROVAL: 'Execute with approval',
  EXECUTE: 'Execute (unattended)',
};
export const AUTONOMY_HINTS: Record<string, string> = {
  SUGGEST: 'Read-only analysis — the agent proposes but changes nothing.',
  DRAFT: 'May edit files and run tests, but not commit or open a PR.',
  EXECUTE_WITH_APPROVAL: 'Full toolset; outward actions (open a PR) hold for your OK.',
  EXECUTE: 'Full autonomy — no approval gates.',
};

// Minimal shape we read off the project's sprint list for the picker. The
// sprints API is currently untyped, so annotating just the fields this
// control touches keeps it off the no-explicit-any warning list.
export type SprintOption = { id: string; name: string; status: string };

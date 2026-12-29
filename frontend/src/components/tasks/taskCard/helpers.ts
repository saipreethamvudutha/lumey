/**
 * Agent-run status → a compact dot + label for the board card, so a task shows
 * its *execution* state, not just its column. Cobalt for live work; a pulse on
 * the two states that want a human's eye (RUNNING, AWAITING_INPUT).
 */
export const RUN_STATUS: Record<string, { label: string; dot: string; text: string }> = {
  QUEUED:          { label: 'Queued',      dot: 'bg-gray-400',                text: 'text-content-secondary' },
  RUNNING:         { label: 'Running',     dot: 'bg-brand-500 animate-pulse', text: 'text-brand-600 dark:text-brand-400' },
  PAUSED:          { label: 'Paused',      dot: 'bg-indigo-400',              text: 'text-indigo-600 dark:text-indigo-400' },
  AWAITING_REVIEW: { label: 'In review',   dot: 'bg-amber-500',               text: 'text-amber-600 dark:text-amber-400' },
  AWAITING_INPUT:  { label: 'Needs input', dot: 'bg-amber-500 animate-pulse', text: 'text-amber-600 dark:text-amber-400' },
  BLOCKED:         { label: 'Blocked',     dot: 'bg-rose-500',                text: 'text-rose-600 dark:text-rose-400' },
  SUCCEEDED:       { label: 'Succeeded',   dot: 'bg-emerald-500',             text: 'text-emerald-600 dark:text-emerald-400' },
  FAILED:          { label: 'Failed',      dot: 'bg-rose-500',                text: 'text-rose-600 dark:text-rose-400' },
  CANCELLED:       { label: 'Cancelled',   dot: 'bg-gray-400',                text: 'text-content-secondary' },
};

/** The run's pull-request state → a coloured chip (on-brand, no purple). */
export const PR_STATE: Record<string, { label: string; text: string; chip: string }> = {
  OPEN:   { label: 'Open',   text: 'text-brand-600 dark:text-brand-400', chip: 'bg-brand-50 text-brand-700 dark:bg-brand-500/10 dark:text-brand-300' },
  MERGED: { label: 'Merged', text: 'text-emerald-600 dark:text-emerald-400', chip: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400' },
  CLOSED: { label: 'Closed', text: 'text-content-secondary', chip: 'bg-surface-muted text-content-secondary' },
};

/** Runs parked on a human — the two states that should visually pull the eye. */
export const AWAITING = new Set(['AWAITING_REVIEW', 'AWAITING_INPUT']);

/**
 * Autonomy mode → a compact pill (short label + tone). This is the per-task
 * trust level enforced in the runtime — SUGGEST/DRAFT are read/draft-only,
 * EXECUTE runs unattended. Shown so a human can read "how much rope this run
 * has" at a glance. Neutral tone escalates to cobalt as autonomy widens.
 */
export const AUTONOMY: Record<string, { label: string; cls: string; title: string }> = {
  SUGGEST:               { label: 'Suggest',  cls: 'bg-surface-muted text-content-secondary', title: 'Suggest only — read-only analysis, no changes.' },
  DRAFT:                 { label: 'Draft',    cls: 'bg-sky-500/12 text-sky-700 dark:text-sky-300', title: 'Draft — may edit and test, but not commit or open a PR.' },
  EXECUTE_WITH_APPROVAL: { label: 'Approve',  cls: 'bg-brand-500/12 text-brand-700 dark:text-brand-300', title: 'Execute with approval — full toolset; outward actions need your OK.' },
  EXECUTE:               { label: 'Execute',  cls: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300', title: 'Execute — full autonomy, no approval gates.' },
};

/**
 * Compact elapsed time for a run: live (startedAt → now) while it's still
 * going, or fixed (startedAt → endedAt) once it's finished. `12m 04s`, `3h 8m`,
 * `45s`. Returns null when the run never started (still QUEUED).
 */
export function runElapsed(startedAt?: string | null, endedAt?: string | null): string | null {
  if (!startedAt) return null;
  const start = new Date(startedAt).getTime();
  const end = endedAt ? new Date(endedAt).getTime() : Date.now();
  const s = Math.max(0, Math.round((end - start) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60 ? ` ${String(s % 60).padStart(2, '0')}s` : ''}`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

/**
 * 2026-05-22 product owner policy: CLIENT viewers don't see the identity of
 * AGENT users (e.g. Manjari). Masking lives here, at the rendering
 * boundary, so every consumer of UnifiedTaskCard gets the policy
 * applied without having to remember it.
 *
 * Returns the assignee as the renderer should display it:
 *   - HUMAN assignee, any viewer  → pass-through (real name)
 *   - AGENT assignee, CLIENT viewer → masked to "Internal team"
 *   - AGENT assignee, non-client  → pass-through (full transparency
 *     for the team; agents are normal teammates internally)
 *
 * The `isAnonymous` flag lets the rendering code drop the avatar
 * initial in favor of a generic icon when masked.
 */
export function displayAssignee(assignee: any, viewerRole: string | null): { name: string; isAnonymous: boolean } | null {
  if (!assignee?.name) return null;
  if (viewerRole === 'CLIENT' && assignee.userType === 'AGENT') {
    return { name: 'Internal team', isAnonymous: true };
  }
  return { name: assignee.name, isAnonymous: false };
}

/**
 * Per-column tints for the sticky variant. Light/dark pairs match the rest of
 * the app's tokens — coral/peach for unstarted work, teal for active, slate
 * for review, mint for done. The gradients are subtle so the title text
 * stays readable on light AND dark mode without per-column text-color
 * gymnastics.
 */
/**
 * 2026-05-22 sticky-note refresh (product owner: "doesn't feel like a real sticky").
 *
 * Switched to a classic Post-it palette — saturated enough that each
 * column reads as a DIFFERENT COLOR of paper at a glance, not just a
 * subtle tint.
 *
 *   BACKLOG     → slate paper      (gray, "to be filed")
 *   TODO        → classic yellow   (canonical Post-it)
 *   IN_PROGRESS → sky blue         (active / in motion)
 *   IN_REVIEW   → coral peach      (attention / waiting)
 *   DONE        → mint green       (completed)
 *
 * Dark-mode opacity bumped from ~0.18 → ~0.32. The old values were so
 * faint the dark cards looked like uniformly-tinted dark panels. The
 * new values keep contrast for readable text while letting the color
 * actually read as paper.
 *
 * `paperShadow` adds an asymmetric drop shadow (down + slightly right)
 * so each sticky reads as "lifted off the board" — that's the
 * paper-on-cork cue your eye actually catches, more than the gradient.
 */
export const STICKY_TINT: Record<string, { lightBg: string; darkBg: string; ring: string; dot: string }> = {
  BACKLOG: {
    lightBg: 'bg-gradient-to-br from-slate-200 via-slate-100 to-slate-50',
    darkBg:  'dark:bg-gradient-to-br dark:from-slate-400/[0.30] dark:via-slate-400/[0.22] dark:to-slate-500/[0.18]',
    ring:    'ring-1 ring-slate-400/40 dark:ring-slate-300/30',
    dot:     'bg-slate-500 shadow-[0_0_0_2px_rgba(255,255,255,0.75)] dark:shadow-[0_0_0_2px_rgba(20,20,20,0.7)]',
  },
  TODO: {
    // The canonical yellow Post-it.
    lightBg: 'bg-gradient-to-br from-yellow-200 via-yellow-100 to-amber-100',
    darkBg:  'dark:bg-gradient-to-br dark:from-yellow-400/[0.32] dark:via-yellow-300/[0.24] dark:to-amber-400/[0.20]',
    ring:    'ring-1 ring-yellow-400/50 dark:ring-yellow-300/30',
    dot:     'bg-yellow-500 shadow-[0_0_0_2px_rgba(255,255,255,0.75)] dark:shadow-[0_0_0_2px_rgba(20,20,20,0.7)]',
  },
  IN_PROGRESS: {
    lightBg: 'bg-gradient-to-br from-sky-200 via-sky-100 to-blue-100',
    darkBg:  'dark:bg-gradient-to-br dark:from-sky-400/[0.32] dark:via-sky-300/[0.24] dark:to-blue-400/[0.20]',
    ring:    'ring-1 ring-sky-400/50 dark:ring-sky-300/30',
    dot:     'bg-sky-500 shadow-[0_0_0_2px_rgba(255,255,255,0.75)] dark:shadow-[0_0_0_2px_rgba(20,20,20,0.7)]',
  },
  IN_REVIEW: {
    // Peach/coral — "warm and waiting on you."
    lightBg: 'bg-gradient-to-br from-orange-200 via-amber-100 to-orange-100',
    darkBg:  'dark:bg-gradient-to-br dark:from-orange-400/[0.32] dark:via-amber-300/[0.24] dark:to-orange-400/[0.20]',
    ring:    'ring-1 ring-orange-400/50 dark:ring-orange-300/30',
    dot:     'bg-amber-500 shadow-[0_0_0_2px_rgba(255,255,255,0.75)] dark:shadow-[0_0_0_2px_rgba(20,20,20,0.7)]',
  },
  DONE: {
    lightBg: 'bg-gradient-to-br from-emerald-200 via-green-100 to-lime-100',
    darkBg:  'dark:bg-gradient-to-br dark:from-emerald-400/[0.30] dark:via-green-300/[0.22] dark:to-lime-400/[0.18]',
    ring:    'ring-1 ring-emerald-400/50 dark:ring-emerald-300/30',
    dot:     'bg-emerald-500 shadow-[0_0_0_2px_rgba(255,255,255,0.75)] dark:shadow-[0_0_0_2px_rgba(20,20,20,0.7)]',
  },
};

/**
 * Asymmetric drop shadow shared by every sticky. Heavier than the
 * default `shadow-lift` and offset down-right so the card reads as
 * paper sitting on a board, not a UI panel. Pulled into a single
 * constant so the hover state can grow it consistently.
 */
export const STICKY_PAPER_SHADOW =
  'shadow-[0_2px_3px_-1px_rgba(15,23,42,0.12),0_6px_12px_-3px_rgba(15,23,42,0.14),0_18px_28px_-12px_rgba(15,23,42,0.18)]';
export const STICKY_PAPER_SHADOW_HOVER =
  'hover:shadow-[0_4px_6px_-1px_rgba(15,23,42,0.16),0_12px_22px_-5px_rgba(15,23,42,0.20),0_28px_44px_-16px_rgba(15,23,42,0.26)]';
export const STICKY_PAPER_SHADOW_DARK =
  'dark:shadow-[0_2px_3px_-1px_rgba(0,0,0,0.45),0_8px_18px_-4px_rgba(0,0,0,0.55),0_20px_36px_-12px_rgba(0,0,0,0.65)]';
export const STICKY_PAPER_SHADOW_HOVER_DARK =
  'dark:hover:shadow-[0_6px_8px_-1px_rgba(0,0,0,0.55),0_16px_28px_-6px_rgba(0,0,0,0.62),0_32px_50px_-16px_rgba(0,0,0,0.75)]';

/**
 * Deterministic small rotation per task. Same input → same output, so cards
 * don't visually re-shuffle on every re-render. Range: -1.4° to +1.4°.
 * Hash on the task id (uuid → first 4 hex chars are random enough for the
 * spread we want).
 */
export function stickyRotation(taskId: string | undefined): string {
  if (!taskId) return '0deg';
  // Sum the first 4 hex chars to get a number in [0, 60].
  const slice = taskId.replace(/-/g, '').slice(0, 4);
  let n = 0;
  for (const ch of slice) n += parseInt(ch, 16) || 0;
  const angle = ((n % 29) - 14) / 10; // -1.4 .. +1.4
  return `${angle}deg`;
}

// Status → tone for the small status pill in the list variant. Brand violet for
// active work, amber for review, emerald for done — matches the Kanban column dots.
export const STATUS_PILL: Record<string, string> = {
  TODO:        'bg-blue-100 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300',
  IN_PROGRESS: 'bg-brand-100 text-brand-700 dark:bg-brand-500/15 dark:text-brand-300',
  IN_REVIEW:   'bg-amber-100 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300',
  DONE:        'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300',
  BACKLOG:     'bg-surface-muted text-content-secondary dark:bg-surface-raised dark:text-content-secondary',
};

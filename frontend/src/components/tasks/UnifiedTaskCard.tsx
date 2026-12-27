import { cn } from '@/lib/cn';
import { PRIORITY_COLORS, PRIORITY_LABELS, TASK_STATUS_LABELS, TASK_TYPE_LABELS, TASK_TYPE_COLORS } from '@/lib/constants';
import { getAcceptanceCriterionStatus } from '@/lib/acceptanceCriteria';
import { useAuthStore } from '@/stores/authStore';
import {
  STICKY_TINT,
  STICKY_PAPER_SHADOW,
  STICKY_PAPER_SHADOW_HOVER,
  STICKY_PAPER_SHADOW_DARK,
  STICKY_PAPER_SHADOW_HOVER_DARK,
  STATUS_PILL,
  displayAssignee,
  stickyRotation,
} from './taskCard/helpers';
import { ClaimLock } from './taskCard/ClaimLock';
import { CardRunButton } from './taskCard/CardRunButton';
import { KanbanBadgesRow } from './taskCard/KanbanBadgesRow';
import { AgentExecutionBlock } from './taskCard/AgentExecutionBlock';
import { CardFooter } from './taskCard/CardFooter';

interface UnifiedTaskCardProps {
  task: any;
  variant?: 'kanban' | 'list' | 'compact';
  /**
   * Within the `kanban` variant, choose a visual style:
   *   - `compact` (default): white card on neutral bg, info-dense
   *     padded card. Multi-line.
   *   - `sticky`:  column-tinted gradient, slight rotation, dot
   *     indicator — the "wall of sticky notes" look (refreshed
   *     2026-05-22 with a classic Post-it palette + heavier paper-
   *     on-cork shadow + folded-corner detail).
   *   - `dense`:   single-line row (~32px tall) — status dot, ID,
   *     title, priority pill, assignee avatar. Designed for
   *     dashboards-of-tasks where you want to see 25+ items per
   *     column without scrolling. product owner 2026-05-22 ask: "make
   *     compact actually compact".
   *
   * The board-level toggle picks per-user; ignored on `list` and `compact` variants.
   */
  cardStyle?: 'compact' | 'sticky' | 'dense';
  showProject?: boolean;
  isDone?: boolean;
  className?: string;
}

export function UnifiedTaskCard({ task, variant = 'kanban', cardStyle = 'compact', showProject = true, isDone, className }: UnifiedTaskCardProps) {
  const priorityColor = PRIORITY_COLORS[task.priority as keyof typeof PRIORITY_COLORS] || '#6b7280';
  const typeColor = TASK_TYPE_COLORS[task.taskType as keyof typeof TASK_TYPE_COLORS] || '#6b7280';
  const projectSlug = task.project?.slug || '';
  const taskId = task.taskNumber > 0 ? `${projectSlug.toUpperCase()}-${task.taskNumber}` : null;
  const done = isDone || task.status === 'DONE';
  // 2026-05-22 product owner policy: mask agent identities for CLIENT viewers.
  // `viewerRole` is read once at the top; the helper handles the
  // "Internal team" substitution. Every assignee-rendering branch
  // below uses `displayedAssignee` instead of `task.assignee`.
  const viewerRole = useAuthStore((s) => s.user?.role ?? null);
  const displayedAssignee = displayAssignee(task.assignee, viewerRole);
  // Dual ownership: the accountable human (driver). Shown as a paired avatar in
  // the footer when set and distinct from the executor — the human↔agent pair.
  const displayedDriver = displayAssignee(task.driver, viewerRole);
  const showDriverPair = !!(displayedDriver && task.driverId && task.driverId !== task.assigneeId);

  const subtasks = task.subtasks || [];
  const subtasksDone = subtasks.filter((s: any) => s.done).length;
  const subtaskTotal = subtasks.length;

  // Acceptance criteria — surfaced on the card so users see the Done-gate
  // state BEFORE they try to drag. Without this, dragging to Done on a
  // task with unchecked AC silently fails (the toast tells you AFTER
  // the fact). Logic lives in `lib/acceptanceCriteria.ts` so it can be
  // unit-tested independently from this 600-line component, and reused
  // by any future surface that wants to render the same state.
  const acStatus = getAcceptanceCriterionStatus(task);
  const { done: acDone, total: acTotal, allChecked: acAllChecked, blocksDoneFromHere: acGateBlocksDone } = acStatus;

  // ─── Compact: single-line row, ID + title + priority ───
  if (variant === 'compact') {
    return (
      <div className={cn('flex items-center gap-3 py-2', className)}>
        {taskId && <span className="text-[10px] font-mono text-content-muted w-14 shrink-0">{taskId}</span>}
        <span className={cn(
          'text-sm flex-1 truncate',
          done ? 'text-content-muted line-through' : 'text-content',
        )}>{task.title}</span>
        <span className="text-[10px] font-semibold rounded px-1.5 py-0.5" style={{ backgroundColor: priorityColor + '15', color: priorityColor }}>
          {PRIORITY_LABELS[task.priority as keyof typeof PRIORITY_LABELS]}
        </span>
      </div>
    );
  }

  // ─── List: dense row used in tables / queues ───
  if (variant === 'list') {
    return (
      <div className={cn(
        'flex items-center gap-3 px-4 py-3 transition-colors',
        'hover:bg-surface-muted',
        task.isBlocked && 'bg-rose-50/60 dark:bg-rose-500/[0.06]',
        className,
      )}>
        {taskId && <span className="text-[10px] font-mono text-content-muted w-16 shrink-0">{taskId}</span>}
        <span className="w-6 h-5 text-[9px] font-bold rounded flex items-center justify-center shrink-0" style={{ backgroundColor: priorityColor + '15', color: priorityColor }}>
          {PRIORITY_LABELS[task.priority as keyof typeof PRIORITY_LABELS]}
        </span>
        {task.taskType && task.taskType !== 'FEATURE' && (
          <span className="text-[9px] font-semibold rounded px-1 py-0.5 shrink-0" style={{ backgroundColor: typeColor + '15', color: typeColor }}>
            {TASK_TYPE_LABELS[task.taskType as keyof typeof TASK_TYPE_LABELS]}
          </span>
        )}
        <div className="flex-1 min-w-0">
          <p className={cn(
            'text-sm font-medium truncate',
            done ? 'text-content-muted line-through' : 'text-content',
          )}>{task.title}</p>
          {showProject && <p className="text-[10px] text-content-muted">{task.project?.name}</p>}
        </div>
        {task.storyPoints && (
          <span className="text-[10px] font-bold text-brand-600 dark:text-brand-300 bg-brand-50 dark:bg-brand-500/15 rounded-full px-1.5 py-0.5 shrink-0">
            {task.storyPoints}pt
          </span>
        )}
        {task.isBlocked && (
          <span className="text-[10px] font-semibold bg-rose-100 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 rounded px-1.5 py-0.5 shrink-0">
            Blocked
          </span>
        )}
        <span className={cn('text-[10px] font-medium rounded-full px-2 py-0.5 shrink-0', STATUS_PILL[task.status] || STATUS_PILL.BACKLOG)}>
          {TASK_STATUS_LABELS[task.status as keyof typeof TASK_STATUS_LABELS]}
        </span>
      </div>
    );
  }

  // ─── Dense: single-line row (product owner 2026-05-22) ───
  //
  // ~36px tall, one row per task. Status dot · ID · title · assignee
  // name + avatar · priority pill. Designed for boards where you want
  // 25+ tasks visible without scrolling.
  //
  // 2026-05-22 polish (product owner follow-up): title bumped to text-[13px]
  // and the assignee NAME is shown next to the avatar (not just the
  // initial letter) so you can see WHO has the task at a glance, not
  // just the color of an avatar circle. The whole row reads:
  //
  //   ● AURORA-AI-25  vector.dev C3 development         Alex Kumar ⓟ  [P0]
  //
  // On narrow widths the name truncates first; the title still wraps
  // visible because it's the flex-1 element.
  if (cardStyle === 'dense' && variant === 'kanban') {
    const denseTint = STICKY_TINT[task.status] ?? STICKY_TINT.BACKLOG;
    // product owner 2026-05-22 bug: dense rows were overflowing the column on
    // narrow widths (min-w-[176px]). The full slug-prefixed task ID +
    // assignee name were too wide together → row clipped to the right
    // of the column → cards looked truncated on the LEFT edge of the
    // visible area (e.g. "AURORA-AI-1" displayed as "N-1").
    //
    // Fix: use a SHORT id format in dense mode (#25 instead of
    // AURORA-AI-25), make assignee name responsive (hidden on narrow
    // columns, visible on wide ones), and add `overflow-hidden` to
    // the row container so any residual overflow clips cleanly
    // INSIDE the card rather than leaking out across columns.
    const shortId = typeof task.taskNumber === 'number' && task.taskNumber > 0
      ? `#${task.taskNumber}`
      : null;
    return (
      <div
        className={cn(
          'group/dense relative flex items-center gap-2 px-2 py-1.5 min-w-0 overflow-hidden',
          'rounded-md border transition-colors',
          'bg-surface',
          task.isBlocked
            ? 'border-rose-200 dark:border-rose-500/30 bg-rose-50/40 dark:bg-rose-500/[0.04]'
            : 'border-line',
          'hover:border-brand-300 dark:hover:border-brand-500/40',
          'hover:bg-surface-muted',
          className,
        )}
        title={taskId ? `${taskId} — ${task.title}` : task.title}
      >
        {/* Status dot — the one consistent left-anchor */}
        <span className={cn('w-2 h-2 rounded-full shrink-0', denseTint.dot)} aria-hidden />

        {/* Short ID: #25 instead of AURORA-AI-25. The full id is on the
            row tooltip if anyone needs it. Tiny + tabular-nums so
            column alignment stays readable across rows. */}
        {shortId && (
          <span className="text-[10.5px] font-mono text-content-muted shrink-0 tabular-nums">
            {shortId}
          </span>
        )}

        {/* Title — flex-1, truncated. Primary content of the row. */}
        <span
          className={cn(
            'flex-1 min-w-0 truncate text-[13px] font-medium leading-tight',
            done
              ? 'text-content-muted line-through'
              : 'text-content',
          )}
        >
          {task.title}
        </span>

        {/* AC dot — single-pixel signal that the Done-gate would block.
            Dense view is too tight for a full "AC 1/3" chip, so we just
            show a small dot when the gate is currently blocking + a
            tooltip with the count. Quiet for tasks with no AC or all
            ACs checked. Green if everything is checked (positive signal
            that this card is ready to ship). */}
        {acTotal > 0 && (
          <span
            className={cn(
              'shrink-0 w-1.5 h-1.5 rounded-full',
              acAllChecked
                ? 'bg-emerald-500'
                : acGateBlocksDone
                ? 'bg-amber-500'
                : 'bg-gray-300 dark:bg-surface',
            )}
            title={
              acAllChecked
                ? `All ${acTotal} acceptance criteria checked — ready for Done`
                : `${acDone}/${acTotal} acceptance criteria checked. ${acTotal - acDone} still ${acTotal - acDone === 1 ? 'needs' : 'need'} ticking before this can move to Done.`
            }
            aria-label={`Acceptance criteria ${acDone} of ${acTotal} complete`}
          />
        )}

        {/* Assignee — avatar always shows; name appears only when the
            column has room (`@xs/dense:` query). Below ~260px column
            width the name hides but the avatar + tooltip preserve
            "who". Agent identity masked for client viewers. */}
        {displayedAssignee ? (
          <span className="flex items-center gap-1 shrink-0 min-w-0" title={displayedAssignee.name}>
            {/* Name hidden in dense mode — the avatar + tooltip on the
                row preserve "who" without eating column width. Avoiding
                an explicit container-query here because the project
                doesn't have @tailwindcss/container-queries configured. */}
            <span
              className={cn(
                'inline-flex w-4.5 h-4.5 rounded-full items-center justify-center text-[9.5px] font-semibold text-white shrink-0',
                displayedAssignee.isAnonymous
                  ? 'bg-gradient-to-br from-slate-400 to-slate-600'
                  : 'bg-gradient-to-br from-brand-400 to-brand-600',
              )}
              style={{ width: '18px', height: '18px' }}
            >
              {displayedAssignee.isAnonymous ? '∗' : displayedAssignee.name.charAt(0).toUpperCase()}
            </span>
          </span>
        ) : (
          <span className="flex items-center gap-1 shrink-0" title="Unassigned">
            <span
              className="inline-flex rounded-full border border-dashed border-line-strong items-center justify-center text-[9.5px] text-content-muted shrink-0"
              style={{ width: '18px', height: '18px' }}
            >
              ?
            </span>
          </span>
        )}

        {/* Blocked + priority — trailing badges */}
        {task.isBlocked && (
          <span
            className="text-[9px] font-bold rounded px-1 py-0 bg-rose-100 dark:bg-rose-500/20 text-rose-700 dark:text-rose-300 shrink-0"
            title="Blocked"
          >
            !
          </span>
        )}
        <span
          className="text-[9.5px] font-bold rounded px-1 py-0.5 shrink-0 tabular-nums"
          style={{ backgroundColor: priorityColor + '15', color: priorityColor }}
          title={`Priority ${PRIORITY_LABELS[task.priority as keyof typeof PRIORITY_LABELS]}`}
        >
          {task.priority}
        </span>
      </div>
    );
  }

  // ─── Default: Kanban variant ───
  // Sticky vs compact branch off here. Same content rendered inside; just a
  // different shell + a corner indicator dot in sticky.
  const isSticky = cardStyle === 'sticky';
  const tint = isSticky ? (STICKY_TINT[task.status] ?? STICKY_TINT.BACKLOG) : null;
  const stickyStyle = isSticky
    ? { transform: `rotate(${stickyRotation(task.id)})` }
    : undefined;

  return (
    <div
      className={cn(
        // 2026-05-22 sticky tightening (product owner): the sticky was carrying
        // p-3 (12px each side) which made each card noticeably bulkier
        // than compact. New treatment: px-3 py-2.5 keeps the horizontal
        // breathing room (titles read better with space on the sides)
        // but trims 2-3px of vertical chrome. Combined with the tighter
        // internal margins below this knocks ~10px off each sticky.
        isSticky ? 'px-3 py-2.5 relative group/card' : 'px-2.5 py-2 relative group/card',
        isSticky
          ? cn(
              'rounded-lg',
              tint!.lightBg,
              tint!.darkBg,
              tint!.ring,
              // 2026-05-22 sticky refresh: heavier, asymmetric paper-on-cork
              // shadow + larger hover lift. The new shadows are inline
              // arbitrary values (Tailwind utilities can't express the
              // offset + spread combo we need) — shared as constants at
              // the top of the file so every sticky uses the same recipe.
              STICKY_PAPER_SHADOW,
              STICKY_PAPER_SHADOW_DARK,
              STICKY_PAPER_SHADOW_HOVER,
              STICKY_PAPER_SHADOW_HOVER_DARK,
              'transition-[box-shadow] duration-200',
              // Note: we DON'T add a hover translate here. The base
              // sticky already carries an inline `transform: rotate(...)`
              // and stacking Tailwind's translate utilities would
              // overwrite it (loses the per-task tilt on hover). The
              // larger hover shadow already creates the "press up"
              // illusion the eye reads.
              task.isBlocked && 'ring-2 ring-rose-400/60 dark:ring-rose-400/40',
            )
          : cn(
              'rounded-xl',
              'bg-surface border dark:bg-surface',
              'shadow-soft dark:shadow-soft-dark',
              task.isBlocked
                ? 'border-rose-200 dark:border-rose-500/30 bg-rose-50/40 dark:bg-rose-500/[0.04]'
                : 'border-line',
            ),
        className,
      )}
      style={stickyStyle}
    >
      {/* Sticky-only: small dot indicator in the top-left, like the reference
          image. Color tracks the column tone — visual scan tells you what
          column a card belongs to even when it's mid-drag. */}
      {isSticky && (
        <>
          <span
            className={cn('absolute -top-1 -left-1 w-2 h-2 rounded-full', tint!.dot)}
            aria-hidden
          />
          {/* Folded corner — product owner 2026-05-22: "the fold in the corner
              is less". Two-layer fold so it reads as a peeled-up edge,
              not just a darker triangle:
                1. Underneath:  a slightly darker triangle in the
                   bottom-right (the back side of the lifted paper
                   visible from below). Same column tone but slightly
                   muted.
                2. On top:      the original sticky color, clipped to
                   exclude that bottom-right triangle. A subtle inset
                   shadow along the diagonal cut completes the
                   "casting a shadow on the page" illusion.
              Larger now (16px vs the old 12px) so the fold reads at
              a glance, not just on close inspection. */}
          <span
            aria-hidden
            className={cn(
              'absolute bottom-0 right-0 w-4 h-4 rounded-br-lg pointer-events-none overflow-hidden',
            )}
          >
            {/* Layer 1: the "back of the page" — a darker patch
                showing through where the corner has lifted. */}
            <span
              className={cn(
                'absolute inset-0',
                'bg-gradient-to-br from-black/25 via-black/15 to-black/30',
                'dark:from-black/55 dark:via-black/45 dark:to-black/60',
              )}
              style={{ clipPath: 'polygon(100% 0, 100% 100%, 0 100%)' }}
            />
            {/* Layer 2: a soft highlight on the diagonal edge where
                the paper is lifting — catches "the light." */}
            <span
              className={cn(
                'absolute inset-0',
                'bg-gradient-to-br from-transparent via-white/20 to-transparent',
                'dark:via-white/15',
              )}
              style={{ clipPath: 'polygon(0 100%, 100% 0, 100% 6%, 6% 100%)' }}
            />
          </span>
        </>
      )}

      {/* Claim lock — the human↔agent harmony cue. While an agent run is live on
          this task, a corner badge says who "owns" it right now, so a human never
          silently grabs a card an agent is working. RUNNING = actively working
          (bot + pulse), AWAITING_INPUT = needs you, AWAITING_REVIEW = ready to
          review. Terminal/idle runs show nothing. */}
      <ClaimLock task={task} />

      {/* Run-with-agent — appears on hover when the card is dispatch-able and the
          viewer holds run.control (self-hides otherwise). ClaimLock owns the
          corner while a run is live; this owns it when one can be started. */}
      <CardRunButton task={task} />

      {/* Task ID + Epic — slightly tighter spacing for sticky now too. */}
      {(taskId || task.epic) && (
        <div className={cn('flex items-center gap-2 min-w-0', isSticky ? 'mb-1' : 'mb-1')}>
          {taskId && <span className="text-[10px] font-mono text-content-muted shrink-0">{taskId}</span>}
          {task.epic && (
            <span className="text-[10px] font-medium rounded px-1.5 py-0.5 truncate" style={{ backgroundColor: task.epic.color + '20', color: task.epic.color }}>
              {task.epic.title}
            </span>
          )}
        </div>
      )}

      {/* Title — stickies get a slightly bolder + larger title so the
          card content reads like a hand-written note (the eye is drawn
          to the title first, then the metadata). Compact stays at
          text-[13px] / font-medium since it leans on the badge row to
          carry information density. */}
      <h4 className={cn(
        'leading-snug line-clamp-2',
        isSticky
          ? 'text-[13.5px] font-semibold mb-1.5'
          : 'text-[13px] font-medium mb-1.5',
        done ? 'text-content-muted line-through' : 'text-content',
      )}>
        {task.title}
      </h4>

      {/* Badges row — tighter gap + margin on sticky so the card
          doesn't grow vertically just because there are 3 badges. */}
      <KanbanBadgesRow
        task={task}
        priorityColor={priorityColor}
        typeColor={typeColor}
        isSticky={isSticky}
        done={done}
      />

      {/* Subtask progress bar */}
      {subtaskTotal > 0 && (
        <div className="mb-2">
          <div className="w-full bg-surface-muted rounded-full h-1 overflow-hidden">
            <div
              className="h-full rounded-full bg-gradient-to-r from-brand-500 to-brand-400 transition-all duration-500"
              style={{ width: `${(subtasksDone / subtaskTotal) * 100}%` }}
            />
          </div>
          <span className="text-[9px] text-content-muted mt-1 inline-block tabular-nums">
            {subtasksDone}/{subtaskTotal} subtasks
          </span>
        </div>
      )}

      {/* Acceptance-criteria badge. Surfaces the Done-gate state so the
          user knows BEFORE they drag whether moving to Done will succeed.
          Tone shifts to amber when the gate would block (task in Review
          or In Progress + at least one AC unchecked). Once all AC are
          ticked, the badge turns green — a positive "ready to ship"
          signal mirroring the Sigs N/N chip on the compliance page. */}
      {acTotal > 0 && (
        <div
          className="mb-2"
          title={
            acAllChecked
              ? 'All acceptance criteria checked — ready for Done'
              : `${acTotal - acDone} acceptance ${acTotal - acDone === 1 ? 'criterion is' : 'criteria are'} still unchecked. Open the task to tick them before moving to Done.`
          }
        >
          <div className="mb-1 flex items-center justify-between text-[9.5px] font-medium tabular-nums">
            <span className={cn(
              'inline-flex items-center gap-1',
              acAllChecked ? 'text-emerald-600 dark:text-emerald-400'
                : acGateBlocksDone ? 'text-amber-600 dark:text-amber-400'
                : 'text-content-muted',
            )}>
              Acceptance {acAllChecked && '✓'}
            </span>
            <span className="text-content-muted">{acDone}/{acTotal}</span>
          </div>
          <div className="h-1 w-full overflow-hidden rounded-full bg-surface-muted">
            <div
              className={cn(
                'h-full rounded-full transition-all duration-500',
                acAllChecked ? 'bg-emerald-500'
                  : acGateBlocksDone ? 'bg-amber-500'
                  : 'bg-brand-500',
              )}
              style={{ width: `${Math.round((acDone / acTotal) * 100)}%` }}
            />
          </div>
        </div>
      )}

      {/* Agentic execution block (reference layout): labeled PR / Model rows,
          then the run-status chip that opens the BOARD-SIDE run drawer — the
          operator inspects a run without leaving the kanban. Only present for
          agent-visible viewers (backend nulls latestRun otherwise). */}
      <AgentExecutionBlock task={task} />

      {/* Footer: driver → executor pair + sprint. Agent identity masked for clients. */}
      <CardFooter
        task={task}
        displayedAssignee={displayedAssignee}
        displayedDriver={displayedDriver}
        showDriverPair={showDriverPair}
      />
    </div>
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';
import { RunDrawer } from './RunDrawer';
import { useRunDrawerStore } from '@/stores/runDrawerStore';
import { DndContext, DragOverlay, closestCorners } from '@dnd-kit/core';
import { Plus } from 'lucide-react';
import { useTasksInfinite, useTaskCounts, useCreateTask, useMoveTask, useUpdateTask } from '@/hooks/useTasks';
import { usePermission } from '@/hooks/usePermission';
import { useAuthStore } from '@/stores/authStore';
import { useViewport } from '@/hooks/useViewport';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { TASK_STATUS_ORDER, TASK_STATUS_LABELS } from '@/lib/constants';
import { cn } from '@/lib/cn';
import { isAgentReady, runNeedsHuman } from '@/lib/agentReadiness';
import { KanbanColumn } from './KanbanColumn';
import { MoveErrorToast } from './MoveErrorToast';
import { KanbanFilterChips, EMPTY_FILTERS, applyKanbanFilters, isAnyFilterActive, isAgentFiled, type KanbanFilters } from './KanbanFilterChips';
import { KeyboardShortcutsModal } from './KeyboardShortcutsModal';
import { BulkActionBar } from './BulkActionBar';
import { useKanbanSelection } from '@/stores/kanbanSelectionStore';
import { DragOverlayCard } from './DragOverlayCard';
import { KanbanToolbar } from './KanbanToolbar';
import { KanbanMobileTabs } from './KanbanMobileTabs';
import { useKanbanViewPrefs } from './hooks/useKanbanViewPrefs';
import { useKanbanBulkSelection } from './hooks/useKanbanBulkSelection';
import { useKanbanKeyboard } from './hooks/useKanbanKeyboard';
import { useKanbanDnd } from './hooks/useKanbanDnd';

interface KanbanBoardProps {
  projectId: string;
  onTaskClick?: (taskId: string) => void;
  /**
   * Hide the toolbar's quick-add / move affordances. The board itself
   * stays interactive for filters + view-mode + maximize; only the
   * mutate-the-data path is suppressed. Used by the Client portal's
   * read-only board.
   */
  readOnly?: boolean;
  /**
   * Client task-request mode: enables quick-add ONLY on the BACKLOG
   * column, disables drag-to-move, and tags every created task with
   * `clientRequested: true` so the server's safe-shape rewriter kicks
   * in (clientVisible=true, status=BACKLOG, no assignee, no sprint).
   * Mutually compatible with `readOnly` — if both are true, this wins
   * (the user is allowed to submit requests).
   */
  clientCreateMode?: boolean;
  /**
   * Scope the board to a single product (PR C). When set, the task
   * fetch is pre-filtered by productId server-side and the board
   * never shows tasks outside that product, regardless of filter chip
   * state. Used by the product detail pages on both admin + client.
   */
  productId?: string;
}

/**
 * Soft WIP limits per status — display-only, never block adds. Defaults are
 * conservative; if a team needs different numbers, we'll wire per-project
 * config in a follow-up. Backlog has no limit (always); DONE has none either
 * (you want completed work to pile up).
 */
const WIP_LIMITS: Record<string, number | undefined> = {
  BACKLOG:     undefined,
  TODO:        20,
  IN_PROGRESS: 8,
  IN_REVIEW:   5,
  DONE:        undefined,
};

export function KanbanBoard({ projectId, onTaskClick, readOnly = false, clientCreateMode = false, productId }: KanbanBoardProps) {
  // The drawer target is global state — clear it when this board unmounts or
  // switches projects, so project A's run never floats over project B's board.
  // MUST be first: this component has conditional early returns below, and
  // hooks may never render conditionally.
  const closeRunDrawer = useRunDrawerStore((s) => s.close);
  useEffect(() => closeRunDrawer, [projectId, closeRunDrawer]);
  // Board search — routed to the BACKEND (task.queries `filters.search`), not a
  // client-side title filter, so it spans the whole project (all pages), not
  // just the tasks already stitched into view. Debounced so each keystroke
  // doesn't refetch; the query key includes the params, so a new search resets
  // the paginated cursor cleanly.
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search.trim(), 250);
  // Pre-filter the task list when scoped to a product (server-side), and fold in
  // the debounced search. Without the product scope we'd fetch every task in the
  // project and filter client-side — wasteful on busy projects.
  const taskQueryParams = useMemo(() => {
    const p: Record<string, string> = {};
    if (productId) p.productId = productId;
    if (debouncedSearch) p.search = debouncedSearch;
    return Object.keys(p).length > 0 ? p : undefined;
  }, [productId, debouncedSearch]);
  // Per-PR 2026-06-04: the board paginates. Backend has no hard cap, so for
  // projects with hundreds-to-thousands of tasks we pull 200 at a time and
  // stitch the pages together client-side. Everything downstream — grouping
  // by status, filters, keyboard nav, drag-and-drop — works on the flat
  // stitched list exactly like the old single-fetch path. A "Load more"
  // affordance shows below the board when there's another page to fetch.
  const PAGE_SIZE = 200;
  const tasksQuery = useTasksInfinite(projectId, taskQueryParams, PAGE_SIZE);
  const { isLoading, hasNextPage, fetchNextPage, isFetchingNextPage } = tasksQuery;
  const tasks = useMemo(
    () => (tasksQuery.data?.pages ?? []).flat(),
    [tasksQuery.data],
  );
  // Per-status totals from the cheap groupBy endpoint — independent of which
  // pages have been loaded. Powers the column header pills and the
  // "Load more" affordance's hint about what's left to fetch.
  const { data: statusTotals } = useTaskCounts(projectId, taskQueryParams);
  const totalTaskCount = useMemo(
    () => (statusTotals ? Object.values(statusTotals).reduce((a, b) => a + b, 0) : 0),
    [statusTotals],
  );
  const createTask = useCreateTask(projectId);
  const moveTask   = useMoveTask();
  const updateTask = useUpdateTask();
  const canCreatePerm  = usePermission('task.create');
  const canCreateRequestPerm = usePermission('task.create_request');
  const canMovePerm    = usePermission('task.move_status');
  const canEdit    = usePermission('task.edit_any');
  // readOnly forces every mutating affordance off, even if the underlying
  // permission would have allowed it. Used by the client portal where
  // viewing is fine but writing isn't (client users don't get task.*
  // permissions at all; this is belt-and-suspenders).
  //
  // clientCreateMode is a separate axis: it ENABLES quick-add specifically
  // for the BACKLOG column even when readOnly is on (the case for clients —
  // they can't move/edit anything, but they can submit requests). Quick-add
  // permission is satisfied by EITHER task.create OR task.create_request.
  const canCreate = (canCreatePerm || (clientCreateMode && canCreateRequestPerm)) && !readOnly;
  // Drag-to-move is disabled on mobile regardless of permission — touch DnD
  // for kanban cards is fiddly even with dnd-kit's TouchSensor, and the
  // mobile single-column view doesn't have a sensible drop target across
  // columns anyway. The status-change path on mobile is the slide-over's
  // status picker.
  const { isMobile } = useViewport();
  const canMove   = canMovePerm && !readOnly && !clientCreateMode && !isMobile;
  const userId     = useAuthStore((s) => s.user?.id ?? null);

  const [quickAdd, setQuickAdd] = useState<{ column: string; title: string } | null>(null);
  const [quickAddError, setQuickAddError] = useState<string | null>(null);
  const [filters, setFilters] = useState<KanbanFilters>(EMPTY_FILTERS);

  // Filters run CLIENT-SIDE over the pages that have been loaded so far. On a
  // paginated board that means a filter would only match the first page(s) —
  // e.g. "assigned to Preetham" silently misses his tasks that live on a
  // not-yet-loaded page (the exact bug product owner hit). So whenever a filter is
  // active and there's another page, pull the rest in until the whole project
  // is loaded — then the client-side filter sees every matching task. With no
  // filter we leave pagination alone (light initial load via "Load more").
  useEffect(() => {
    if (isAnyFilterActive(filters) && hasNextPage && !isFetchingNextPage) {
      void fetchNextPage();
    }
  }, [filters, hasNextPage, isFetchingNextPage, fetchNextPage]);

  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  // Mobile single-column mode: which status the user is currently
  // viewing. Defaults to IN_PROGRESS (the "what's the team doing right
  // now?" answer most people open the board for) — falls back to
  // BACKLOG when empty so a freshly-spun-up project doesn't open on a
  // blank column. Switching tabs is a pure client-side affair; nothing
  // server-side cares about which mobile tab is selected.
  const [mobileStatus, setMobileStatus] = useState<string>('IN_PROGRESS');

  // View mode + collapsed columns — both persisted per-project in localStorage.
  const { view, setView, collapsedColumns, toggleCollapsed } = useKanbanViewPrefs(projectId);

  // Expanded / focus mode: when true, the board takes over the viewport in
  // a fixed overlay so the user can work the kanban without sidebar +
  // page chrome competing for width. Default behaviour is compact-fit —
  // every column shares the available width and the board fits on one
  // screen without horizontal scroll. Esc exits.
  const [expanded, setExpanded] = useState(false);
  // Lock body scroll while the overlay is up so the page underneath
  // doesn't bleed scroll into the kanban.
  useEffect(() => {
    if (!expanded) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, [expanded]);
  const boardRef = useRef<HTMLDivElement | null>(null);

  // ─── Drag-and-drop wiring ───
  const { sensors, activeTask, moveError, setMoveError, handleDragStart, handleDragEnd } =
    useKanbanDnd({ canMove, tasks, moveTask });

  // ─── Group tasks by status, applying filters ───
  // We keep two maps — one for display (filtered) and one for raw counts so
  // WIP-limit pills don't lie about column load when filters are active.
  const { tasksByStatus, unfilteredCounts, filterCounts } = useMemo(() => {
    const filtered: Record<string, any[]> = {};
    const counts: Record<string, number> = {};
    let mine = 0, unassigned = 0, p0 = 0, p1 = 0, blocked = 0, needsHuman = 0, agentReady = 0, agentFiled = 0;
    TASK_STATUS_ORDER.forEach((s) => { filtered[s] = []; counts[s] = 0; });
    (tasks ?? []).forEach((t: any) => {
      counts[t.status] = (counts[t.status] ?? 0) + 1;
      if (applyKanbanFilters(t, filters, userId)) {
        if (filtered[t.status]) filtered[t.status].push(t);
      }
      // Counts for the chips themselves — show how many tasks each chip would
      // produce if it were the only filter on. Cheap to compute here.
      if (t.assigneeId === userId) mine++;
      if (t.assigneeId == null) unassigned++;
      if (t.priority === 'P0') p0++;
      if (t.priority === 'P1') p1++;
      if (t.isBlocked) blocked++;
      if (runNeedsHuman(t)) needsHuman++;
      if (t.status !== 'DONE' && isAgentReady(t)) agentReady++;
      if (isAgentFiled(t)) agentFiled++;
    });
    return {
      tasksByStatus: filtered,
      unfilteredCounts: counts,
      filterCounts: { mine, unassigned, p0, p1, blocked, needsHuman, agentReady, agentFiled },
    };
  }, [tasks, filters, userId]);

  // Flat ordered list of currently-visible tasks — used by keyboard nav so
  // J/K walks the board left-to-right, top-to-bottom. On mobile only the
  // currently-selected status column is on-screen, so we constrain the
  // list — otherwise an attached keyboard could "focus" a task the user
  // can't see.
  const flatVisible = useMemo(() => {
    const out: any[] = [];
    const statuses = isMobile ? [mobileStatus] : TASK_STATUS_ORDER;
    for (const status of statuses) {
      for (const t of tasksByStatus[status] ?? []) out.push(t);
    }
    return out;
  }, [tasksByStatus, isMobile, mobileStatus]);

  // Drop the focus when the focused task is no longer visible (e.g. filter
  // change hid it). Avoids invisible focus rings + stale ↑↓ targets.
  useEffect(() => {
    if (focusedTaskId && !flatVisible.some((t) => t.id === focusedTaskId)) {
      setFocusedTaskId(null);
    }
  }, [flatVisible, focusedTaskId]);

  // ─── Selection store wiring ───
  const setAllSelection = useKanbanSelection((s) => s.setAll);
  const toggleSelection = useKanbanSelection((s) => s.toggle);
  const clearSelection = useKanbanSelection((s) => s.clear);
  const clearAnchor = useKanbanSelection((s) => s.clearAnchor);
  const { selectingColumn, handleColumnSelectAll, visibleIds } = useKanbanBulkSelection({
    projectId,
    productId,
    tasks,
    tasksByStatus,
    flatVisible,
  });

  // ─── Keyboard handler ───
  useKanbanKeyboard({
    flatVisible,
    focusedTaskId,
    setFocusedTaskId,
    tasksByStatus,
    shortcutsOpen,
    setShortcutsOpen,
    quickAdd,
    setQuickAdd,
    expanded,
    setExpanded,
    canCreate,
    canEdit,
    onTaskClick,
    updateTask,
    visibleIds,
    setAllSelection,
    toggleSelection,
    clearSelection,
    collapsedColumns,
  });

  if (isLoading) {
    return (
      <div className="flex gap-4 overflow-x-auto pb-4">
        {TASK_STATUS_ORDER.map((status) => (
          <div key={status} className="flex-shrink-0 w-72 space-y-2">
            <div className="skeleton h-5 rounded w-1/2" />
            <div className="skeleton h-24 rounded-xl" />
            <div className="skeleton h-24 rounded-xl" />
          </div>
        ))}
      </div>
    );
  }

  const handleQuickAdd = async (status: string) => {
    if (!quickAdd?.title.trim()) { setQuickAdd(null); setQuickAddError(null); return; }
    setQuickAddError(null);
    try {
      // In client-request mode, force BACKLOG (defense in depth on top of the
      // server) and flag the task as a client request so the server's
      // safe-shape rewriter kicks in. Internal users take the unchanged path.
      // When the board is product-scoped, every newly-created task inherits
      // that product — auto-scoping is what the user expects when they
      // click + on a product detail kanban.
      const basePayload = clientCreateMode
        ? { title: quickAdd.title, status: 'BACKLOG', clientRequested: true, clientVisible: true }
        : { title: quickAdd.title, status };
      const payload = productId ? { ...basePayload, productId } : basePayload;
      await createTask.mutateAsync(payload);
      setQuickAdd(null);
    } catch (err: any) {
      setQuickAddError(err?.response?.data?.error?.message || 'Could not create task. Try again?');
    }
  };

  const filterActive = isAnyFilterActive(filters);

  // Layout decisions for the columns.
  //  - Default (not expanded): all 5 columns share the available width
  //    via flex-1 + min-w. On a 13" laptop this gives ~190px each, which
  //    is enough for sticky tiles but tight for the compact card. Users
  //    who want more breathing room hit the maximize button.
  //  - Expanded: fixed 18rem columns, horizontal scroll if the viewport
  //    can't fit all of them. This is the "give me the whole screen, I
  //    want to read tasks" mode.
  const colWrapperClass = expanded
    ? 'shrink-0 w-72'
    : 'flex-1 basis-0 min-w-[176px] max-w-[20rem]';
  const rowClass = expanded
    ? 'flex gap-4 overflow-x-auto pb-4 -mx-1 px-1 transition-colors'
    : 'flex gap-3 pb-2 -mx-1 px-1 transition-colors';

  const boardCore = (
    <div ref={boardRef} className={cn(expanded && 'h-full flex flex-col min-h-0')}>
      {/* Board-side run drawer (reference UX) — opened from card run chips. */}
      <RunDrawer />
      {/* Move-error toast. Sits above the toolbar so it's the first thing
          the user sees when a drag silently snaps back. Pulled out of the
          DndContext so re-rendering on dismiss doesn't disturb in-flight
          drags. The text is the actual server error (acceptance-criteria
          gate, permission gate, illegal transition, etc.) so the user
          knows what to fix instead of staring at a board that "feels
          broken". */}
      <MoveErrorToast
        error={moveError}
        onDismiss={() => setMoveError(null)}
        onOpenTask={onTaskClick}
      />

      {/* Toolbar — filter chips + view-mode toggle + maximize + help hint */}
      <KanbanToolbar
        filters={filters}
        onFiltersChange={(next) => {
          // Invalidate the shift-click anchor when filters change so
          // the next shift-click doesn't fill a stale range across
          // cards the user can no longer see (QA K-M1).
          setFilters(next);
          clearAnchor();
        }}
        filterCounts={filterCounts}
        projectId={projectId}
        clientCreateMode={clientCreateMode}
        search={search}
        onSearchChange={setSearch}
        view={view}
        setView={setView}
        expanded={expanded}
        setExpanded={setExpanded}
        onOpenShortcuts={() => setShortcutsOpen(true)}
      />

      <KanbanMobileTabs
        tasksByStatus={tasksByStatus}
        unfilteredCounts={unfilteredCounts}
        mobileStatus={mobileStatus}
        onSelect={(status) => { setMobileStatus(status); setQuickAdd(null); }}
        filterActive={filterActive}
      />

      <DndContext
        sensors={sensors}
        collisionDetection={closestCorners}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
      >
        <div className={cn(
          // Mobile: single-column. Stack vertically full-width.
          // Desktop: existing flex row of 5 columns.
          isMobile
            ? 'flex flex-col gap-3 pb-2'
            : rowClass,
          // The expanded mode owns its own scroll; let the column row
          // grow to fill the overlay's remaining height. min-h-0 is
          // required for the inner overflow-y on columns to work in
          // a flex parent (flexbug 4). Expanded mode only matters on
          // desktop — mobile already has the column filling the screen.
          !isMobile && expanded && 'flex-1 min-h-0',
          // Sticky mode wraps the columns in a darker panel reminiscent of
          // a physical kanban — gives the cards a "pinned to a board"
          // feel rather than floating in the page background.
          view === 'sticky' && cn(
            'rounded-2xl p-3 sm:p-4',
            'bg-slate-100 dark:bg-[#0f0f14]',
            'ring-1 ring-slate-200 dark:ring-brand-500/15',
            'shadow-soft dark:shadow-soft-dark',
          ),
        )}>
          {/* On mobile we render only the currently-selected status; on
              desktop we render all five. Same column component either way
              so quick-add, sticky vs compact card style, and aging-dot
              behavior all carry over without per-mode branching. */}
          {(isMobile ? [mobileStatus] : TASK_STATUS_ORDER).map((status) => (
            <div key={status} className={cn(
              isMobile ? 'w-full' : colWrapperClass,
              'flex flex-col min-w-0',
            )}>
              {/* Inline quick-add — appears above the column when triggered (C key or + button) */}
              {quickAdd?.column === status && (
                <div className="w-full mb-2 animate-fade-in-down">
                  <div className={cn(
                    'rounded-lg p-3',
                    'bg-surface border border-brand-400 dark:bg-surface-raised dark:border-brand-500/50',
                    'shadow-lift dark:shadow-lift-dark',
                  )}>
                    <input
                      autoFocus
                      value={quickAdd.title}
                      onChange={(e) => setQuickAdd({ ...quickAdd, title: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') { e.preventDefault(); handleQuickAdd(status); }
                        if (e.key === 'Escape') { e.preventDefault(); setQuickAdd(null); }
                      }}
                      onBlur={() => handleQuickAdd(status)}
                      placeholder={clientCreateMode ? 'What do you need? Briefly…' : 'Task title…'}
                      className="w-full text-sm bg-transparent border-0 outline-none p-0 text-content placeholder:text-content-muted focus:ring-0"
                      style={{ boxShadow: 'none' }}
                    />
                    <p className="mt-2 text-[10px] text-content-muted">
                      <kbd className="px-1 py-0.5 rounded bg-surface-muted text-content-secondary font-mono">↵</kbd> {clientCreateMode ? 'send to team' : 'add'}
                      <span className="mx-1.5">·</span>
                      <kbd className="px-1 py-0.5 rounded bg-surface-muted text-content-secondary font-mono">Esc</kbd> cancel
                    </p>
                    {quickAddError && quickAdd?.column === status && (
                      <p className="mt-2 text-[11px] text-rose-600 dark:text-rose-400 leading-snug">
                        {quickAddError}
                      </p>
                    )}
                  </div>
                </div>
              )}

              <KanbanColumn
                id={status}
                title={TASK_STATUS_LABELS[status]}
                tasks={tasksByStatus[status]}
                // Server-truth total for this column — header pill shows the
                // real number across all pages, not "how many have I scrolled
                // in". When the filter chips are active and would trim the
                // count, we still display the unfiltered total so the WIP
                // signal stays honest.
                totalCount={statusTotals?.[status]}
                onSelectAllInColumn={(currentlyAll) => handleColumnSelectAll(status, currentlyAll)}
                selectAllPending={selectingColumn === status}
                onTaskClick={onTaskClick}
                // In clientCreateMode the + button only appears on BACKLOG —
                // the team triages from there, so other columns are not a
                // legal entry point for a client request. Internal users
                // (canCreate without clientCreateMode) get the + on every
                // column as before.
                canCreate={clientCreateMode ? (canCreate && status === 'BACKLOG') : canCreate}
                canMove={canMove}
                quickAddLabel={clientCreateMode ? 'Submit a request' : undefined}
                onQuickAdd={() => setQuickAdd({ column: status, title: '' })}
                wipLimit={WIP_LIMITS[status]}
                unfilteredCount={filterActive ? (statusTotals?.[status] ?? unfilteredCounts[status]) : undefined}
                focusedTaskId={focusedTaskId}
                visibleOrder={visibleIds}
                cardStyle={view}
                fit={expanded ? 'fixed' : 'fluid'}
                // Collapse is desktop-only — on mobile we already render
                // a single column at a time via mobileStatus, so folding
                // it would leave the page blank.
                collapsed={!isMobile && collapsedColumns.has(status)}
                onToggleCollapse={isMobile ? undefined : () => toggleCollapsed(status)}
              />
            </div>
          ))}
        </div>

        {/* Load-more affordance for projects too big to fit in the initial
            page. We don't auto-fetch on scroll — the kanban has independent
            inner-scroll per column, so a unified "you scrolled to the
            bottom" signal doesn't translate. An explicit button under the
            board lets the user pull the next page when they want it; the
            counts hint at how much is left. Disappears once everything is
            loaded. */}
        {hasNextPage && (
          <div className="flex items-center justify-center pt-3 pb-1">
            <button
              type="button"
              onClick={() => { void fetchNextPage(); }}
              disabled={isFetchingNextPage}
              className={cn(
                'inline-flex items-center gap-2 px-3 py-1.5 rounded-md text-[11px] font-medium transition-colors',
                'border border-line',
                'bg-surface-raised',
                'text-content',
                'hover:border-brand-300 dark:hover:border-brand-500/40',
                'disabled:opacity-60 disabled:cursor-not-allowed',
              )}
            >
              <Plus size={13} />
              {isFetchingNextPage
                ? 'Loading more tasks…'
                : totalTaskCount > 0
                  ? `Load more (${tasks.length} of ${totalTaskCount} loaded)`
                  : 'Load more tasks'}
            </button>
          </div>
        )}

        {/* Drag overlay — shown while a card is being dragged. Uses the
            current view mode so the ghost matches the board (QA K-H2:
            in sticky mode the overlay was always the white compact
            card, which looked jarring while dragging a coloured sticky). */}
        <DragOverlay>
          {activeTask && canMove ? <DragOverlayCard task={activeTask} cardStyle={view} /> : null}
        </DragOverlay>
      </DndContext>

      <KeyboardShortcutsModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
      <BulkActionBar projectId={projectId} />
    </div>
  );

  if (!expanded) return boardCore;

  // Expanded overlay — fixed-position viewport-fill so the kanban can
  // breathe without the AppShell sidebar + page chrome stealing
  // horizontal real estate. Mouse and keyboard still target the same
  // React tree, so all the existing handlers (filters, dnd-kit sensors,
  // selection state, shortcuts) keep working unchanged.
  return (
    <>
      {/* Keep the spot in the page so the layout doesn't jump on exit. */}
      <div className="rounded-2xl border border-dashed border-line bg-gray-50/40 dark:bg-surface py-10 text-center text-[12px] text-content-muted">
        Board is in focus mode — press <kbd className="mx-1 px-1.5 py-0.5 rounded bg-surface-muted font-mono">Esc</kbd> or click <span className="font-medium text-content-secondary">Exit</span> to return.
      </div>
      <div
        className="fixed inset-0 z-[55] bg-surface-muted overflow-hidden p-5 flex flex-col"
        role="dialog"
        aria-modal="true"
        aria-label="Project board — full screen"
      >
        {boardCore}
      </div>
    </>
  );
}

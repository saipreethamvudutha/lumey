import { LayoutGrid, StickyNote, Rows, Maximize2, Minimize2 } from 'lucide-react';
import { cn } from '@/lib/cn';
import { KanbanFilterChips, type KanbanFilters } from './KanbanFilterChips';
import { ViewToggleButton } from './ViewToggleButton';

interface KanbanToolbarProps {
  filters: KanbanFilters;
  onFiltersChange: (next: KanbanFilters) => void;
  filterCounts: { mine: number; unassigned: number; p0: number; p1: number; blocked: number };
  projectId: string;
  clientCreateMode: boolean;
  view: 'compact' | 'sticky' | 'dense';
  setView: (v: 'compact' | 'sticky' | 'dense') => void;
  expanded: boolean;
  setExpanded: (updater: boolean | ((v: boolean) => boolean)) => void;
  onOpenShortcuts: () => void;
}

/**
 * Toolbar — filter chips + view-mode toggle + maximize + help hint.
 */
export function KanbanToolbar({
  filters,
  onFiltersChange,
  filterCounts,
  projectId,
  clientCreateMode,
  view,
  setView,
  expanded,
  setExpanded,
  onOpenShortcuts,
}: KanbanToolbarProps) {
  return (
    <div className={cn(
      'flex items-center justify-between gap-3 flex-wrap',
      expanded ? 'mb-4 px-1' : 'mb-3',
    )}>
      <KanbanFilterChips
        filters={filters}
        onChange={onFiltersChange}
        counts={filterCounts}
        projectId={projectId}
        clientView={clientCreateMode}
      />
      {/* Desktop-only toolbar controls. The view toggle, focus mode, and
          keyboard-shortcuts hint don't apply on mobile (no keyboard, no
          multi-column layout that benefits from focus mode), so we
          hide them rather than try to squeeze them onto a 390px row. */}
      <div className="hidden lg:flex items-center gap-3">
        {/* View toggle — three modes, in order of decreasing visual
            richness:
              Sticky  — wall of color-tinted Post-its, slight rotation,
                        paper-on-cork shadow (default; classic kanban)
              Compact — neutral cards with multi-line content
                        (the "professional" mode)
              Dense   — single-line rows (~32px each), status dot ·
                        title · priority · avatar. Designed for boards
                        with 25+ tasks per column where you want every
                        item visible without scrolling. Pankaj
                        2026-05-22 ask.
            Choice persists per project via localStorage. */}
        <div className="inline-flex items-center gap-0.5 p-0.5 rounded-md bg-surface-muted">
          <ViewToggleButton
            active={view === 'sticky'}
            onClick={() => setView('sticky')}
            icon={<StickyNote size={13} />}
            label="Sticky"
          />
          <ViewToggleButton
            active={view === 'compact'}
            onClick={() => setView('compact')}
            icon={<LayoutGrid size={13} />}
            label="Compact"
          />
          <ViewToggleButton
            active={view === 'dense'}
            onClick={() => setView('dense')}
            icon={<Rows size={13} />}
            label="Dense"
          />
        </div>
        {/* Maximize / Minimize — toggles the focus-mode overlay. */}
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className={cn(
            'inline-flex items-center gap-1.5 px-2 py-1 rounded-md text-[11px] font-medium transition-colors',
            'border border-line',
            'bg-surface-raised',
            'text-content-secondary',
            'hover:text-content',
            'hover:border-brand-300 dark:hover:border-brand-500/40',
          )}
          title={expanded ? 'Exit full screen (Esc or F)' : 'Full screen (F)'}
          aria-pressed={expanded}
        >
          {expanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          <span>{expanded ? 'Exit' : 'Focus'}</span>
        </button>
        <button
          type="button"
          onClick={onOpenShortcuts}
          className="inline-flex items-center gap-1.5 text-[11px] text-content-muted hover:text-content transition-colors"
          title="Keyboard shortcuts"
        >
          <kbd className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded text-[10px] font-mono border border-line bg-surface-muted">
            ?
          </kbd>
          shortcuts
        </button>
      </div>
    </div>
  );
}

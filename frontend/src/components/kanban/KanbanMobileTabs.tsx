import { TASK_STATUS_ORDER, TASK_STATUS_LABELS } from '@/lib/constants';
import { cn } from '@/lib/cn';

interface KanbanMobileTabsProps {
  tasksByStatus: Record<string, any[]>;
  unfilteredCounts: Record<string, number>;
  mobileStatus: string;
  onSelect: (status: string) => void;
  filterActive: boolean;
}

/**
 * ─── Mobile status tab strip ───────────────────────────────────
 * Below the filter chips, above the column. Horizontally
 * scrollable pills, one per status. Active pill is brand-tinted;
 * the count badge mirrors what the desktop column header shows
 * (filtered count when filters are active, raw otherwise).
 * Quickly tappable + one-finger-scrollable, so the lack of a
 * full kanban view doesn't feel like a downgrade.
 *
 * The strip hides at lg+ because the desktop layout already
 * shows every column at once.
 */
export function KanbanMobileTabs({
  tasksByStatus,
  unfilteredCounts,
  mobileStatus,
  onSelect,
  filterActive,
}: KanbanMobileTabsProps) {
  return (
    <div className="lg:hidden mb-3 -mx-1 px-1 overflow-x-auto">
      <div className="flex items-center gap-1.5 min-w-min">
        {TASK_STATUS_ORDER.map((status) => {
          const count = (tasksByStatus[status] ?? []).length;
          const unfiltered = unfilteredCounts[status] ?? 0;
          const isActive = mobileStatus === status;
          return (
            <button
              key={status}
              type="button"
              onClick={() => onSelect(status)}
              className={cn(
                'inline-flex items-center gap-1.5 px-3 h-9 rounded-full',
                'text-[12px] font-medium transition-colors whitespace-nowrap shrink-0',
                'min-h-[44px]',
                isActive
                  ? 'bg-brand-100 text-brand-700 dark:bg-brand-500/20 dark:text-brand-200'
                  : 'bg-surface-muted text-content-secondary dark:bg-surface-raised hover:bg-surface-muted',
              )}
              aria-pressed={isActive}
            >
              <span>{TASK_STATUS_LABELS[status]}</span>
              <span className={cn(
                'text-[10px] font-bold rounded-full px-1.5 py-0.5 tabular-nums',
                isActive
                  ? 'bg-brand-200 text-brand-800 dark:bg-brand-500/30 dark:text-brand-100'
                  : 'bg-surface text-content',
              )}>
                {filterActive ? `${count}/${unfiltered}` : count}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

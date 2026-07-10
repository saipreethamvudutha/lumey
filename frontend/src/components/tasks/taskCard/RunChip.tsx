import { cn } from '@/lib/cn';
import { useRunDrawerStore } from '@/stores/runDrawerStore';
import { RUN_STATUS, runElapsed } from './helpers';

// ─── The run-status chip (reference footer): Queued outline · ● Run #id +
//     elapsed while executing · amber "Needs you" when parked · Succeeded /
//     Failed when done. Clicking opens the board-side run drawer. ───
export function RunChip({ task }: { task: any }) {
  const openDrawer = useRunDrawerStore((s) => s.open);
  const run = task.latestRun;
  if (!run) return null;
  const elapsed = runElapsed(run.startedAt, run.endedAt);

  const open = (e: React.MouseEvent) => {
    e.stopPropagation();
    openDrawer({
      taskId: task.id,
      runId: run.id,
      taskTitle: task.title,
      taskRef: typeof task.taskNumber === 'number' && task.taskNumber > 0 ? `#${task.taskNumber}` : undefined,
      projectId: task.projectId,
    });
  };

  const noDnd = { 'data-no-dnd': true } as const;
  const base = 'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold transition-colors';
  switch (run.status) {
    case 'RUNNING':
      return (
        <button {...noDnd} onClick={open} className={cn(base, 'bg-accent-soft text-accent hover:bg-accent/15')} title="Open run drawer">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" />
          Run #{run.id.slice(0, 6)}{elapsed ? ` · ${elapsed}` : ''}
        </button>
      );
    case 'QUEUED':
      return (
        <button {...noDnd} onClick={open} className={cn(base, 'border border-line bg-surface text-content-secondary hover:bg-surface-muted')} title="Open run drawer">
          Queued
        </button>
      );
    case 'AWAITING_INPUT':
    case 'AWAITING_REVIEW':
    case 'PAUSED':
      return (
        <button {...noDnd} onClick={open} className={cn(base, 'bg-amber-50 text-amber-700 hover:bg-amber-100 dark:bg-amber-500/10 dark:text-amber-400 dark:hover:bg-amber-500/20')} title="Open run drawer">
          {RUN_STATUS[run.status]?.label ?? run.status}
        </button>
      );
    case 'SUCCEEDED':
      return (
        <button {...noDnd} onClick={open} className={cn(base, 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-500/10 dark:text-emerald-400 dark:hover:bg-emerald-500/20')} title="Open run drawer">
          Succeeded
        </button>
      );
    case 'FAILED':
      return (
        <button {...noDnd} onClick={open} className={cn(base, 'bg-rose-50 text-rose-700 hover:bg-rose-100 dark:bg-rose-500/10 dark:text-rose-400 dark:hover:bg-rose-500/20')} title="Open run drawer">
          Failed
        </button>
      );
    default:
      return (
        <button {...noDnd} onClick={open} className={cn(base, 'bg-surface-muted text-content-secondary hover:bg-surface-raised')} title="Open run drawer">
          {RUN_STATUS[run.status]?.label ?? run.status}
        </button>
      );
  }
}

import { UnifiedTaskCard } from '@/components/tasks/UnifiedTaskCard';
import { PRIORITY_COLORS, PRIORITY_LABELS } from '@/lib/constants';
import { cn } from '@/lib/cn';
import { formatDate, isOverdue } from '@/lib/formatters';

// ─── Drag overlay (the "ghost" card following the cursor) ───
//
// In sticky mode we reuse `UnifiedTaskCard` so the overlay carries the
// same column tint, gradient, and rotation as the in-place card. In
// compact mode we keep the more pronounced "lifted brand-ringed paper"
// styling that hints at active drag intent. (QA K-H2.)
export function DragOverlayCard({ task, cardStyle }: { task: any; cardStyle: 'compact' | 'sticky' | 'dense' }) {
  if (cardStyle === 'sticky') {
    return (
      <div className="w-72">
        <UnifiedTaskCard task={task} variant="kanban" cardStyle="sticky" showProject={false} className="ring-2 ring-brand-400/40 shadow-pop dark:shadow-pop-dark" />
      </div>
    );
  }
  const priorityColor = PRIORITY_COLORS[task.priority as keyof typeof PRIORITY_COLORS];
  return (
    <div className={cn(
      'w-72 rounded-xl p-3 rotate-2',
      'bg-surface border-2 dark:bg-surface-raised',
      'shadow-pop dark:shadow-pop-dark',
      'ring-2 ring-brand-400/60 dark:ring-brand-400/50',
      task.isBlocked
        ? 'border-rose-300 dark:border-rose-500/40'
        : 'border-brand-300 dark:border-brand-500/40',
    )}>
      <h4 className="text-[13px] font-medium text-content line-clamp-2 mb-2">{task.title}</h4>
      <div className="flex items-center gap-1.5 flex-wrap">
        <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded"
          style={{ backgroundColor: priorityColor + '20', color: priorityColor }}>
          {PRIORITY_LABELS[task.priority as keyof typeof PRIORITY_LABELS]}
        </span>
        {task.isBlocked && (
          <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded bg-rose-100 dark:bg-rose-500/20 text-rose-700 dark:text-rose-300">
            Blocked
          </span>
        )}
        {task.dueDate && (
          <span className={cn(
            'text-[10px]',
            isOverdue(task.dueDate) ? 'text-rose-600 dark:text-rose-400 font-medium' : 'text-content-muted',
          )}>
            {formatDate(task.dueDate)}
          </span>
        )}
      </div>
    </div>
  );
}

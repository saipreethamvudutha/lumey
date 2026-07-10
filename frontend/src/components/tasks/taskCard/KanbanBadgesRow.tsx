import { Bot } from 'lucide-react';
import { cn } from '@/lib/cn';
import { formatDate, isOverdue } from '@/lib/formatters';
import { PRIORITY_LABELS, TASK_TYPE_LABELS } from '@/lib/constants';

/* Badges row — tighter gap + margin on sticky so the card
   doesn't grow vertically just because there are 3 badges. */
export function KanbanBadgesRow({
  task,
  priorityColor,
  typeColor,
  isSticky,
  done,
}: {
  task: any;
  priorityColor: string;
  typeColor: string;
  isSticky: boolean;
  done: boolean;
}) {
  return (
    <div className={cn('flex items-center flex-wrap', isSticky ? 'gap-1 mb-1.5' : 'gap-1.5 mb-1.5')}>
      <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded" style={{ backgroundColor: priorityColor + '15', color: priorityColor }}>
        {PRIORITY_LABELS[task.priority as keyof typeof PRIORITY_LABELS]}
      </span>
      {task.taskType && task.taskType !== 'FEATURE' && (
        <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded" style={{ backgroundColor: typeColor + '15', color: typeColor }}>
          {TASK_TYPE_LABELS[task.taskType as keyof typeof TASK_TYPE_LABELS]}
        </span>
      )}
      {/* Client-request marker — surfaces the provenance of incoming work so
          the triage team can read it at a glance. Visible to everyone, on
          every variant of the card. */}
      {task.clientRequested && (
        <span
          className="px-1.5 py-0.5 text-[10px] font-semibold rounded bg-indigo-100 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300"
          title="Submitted by the client — needs triage"
        >
          Client request
        </span>
      )}
      {/* Reviewer marker — explicit "→ name" arrow makes the handoff
          visible without the user having to open the card. Only shown
          while the task is IN_REVIEW; once a decision lands the reviewer
          field clears server-side. */}
      {task.status === 'IN_REVIEW' && task.reviewer && (
        <span
          className="px-1.5 py-0.5 text-[10px] font-semibold rounded bg-amber-100 dark:bg-amber-500/20 text-amber-700 dark:text-amber-300 inline-flex items-center gap-0.5"
          title={`Awaiting review from ${task.reviewer.name}${task.reviewer.role === 'CLIENT' ? ' (client)' : ''}`}
        >
          <span aria-hidden>→</span>
          <span className="truncate max-w-[8rem]">{task.reviewer.name}</span>
        </span>
      )}
      {/* Skill routing — which crew specialist works this task. */}
      {task.skill?.name && (
        <span
          className="px-1.5 py-0.5 text-[10px] font-semibold rounded bg-violet-100 dark:bg-violet-500/20 text-violet-700 dark:text-violet-300 inline-flex items-center gap-0.5"
          title={`Agent skill: ${task.skill.name}`}
        >
          <Bot size={9} /> {task.skill.name}
        </span>
      )}
      {task.storyPoints && (
        <span className="px-1.5 py-0.5 text-[10px] font-bold text-brand-600 dark:text-brand-300 bg-brand-50 dark:bg-brand-500/15 rounded">
          {task.storyPoints}pt
        </span>
      )}
      {task.isBlocked && (
        <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded bg-rose-100 dark:bg-rose-500/20 text-rose-700 dark:text-rose-300">
          Blocked
        </span>
      )}
      {task.dueDate && (
        <span className={cn(
          'text-[10px]',
          isOverdue(task.dueDate) && !done
            ? 'text-rose-600 dark:text-rose-400 font-medium'
            : 'text-content-muted',
        )}>
          {formatDate(task.dueDate)}
        </span>
      )}
    </div>
  );
}

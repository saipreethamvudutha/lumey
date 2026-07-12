import { Play } from 'lucide-react';
import { Can } from '@/components/auth/Can';
import { useStartTaskRun } from '@/hooks/useAgentRuns';
import { evaluateRunEligibility } from '@/lib/runEligibility';
import { cn } from '@/lib/cn';

/**
 * "Run with agent" straight from the board card — the most common operator
 * action, one hover away instead of a modal round-trip. Deliberately narrow:
 * it appears ONLY when the card is genuinely dispatch-able and the viewer is
 * allowed to command agents, so the affordance never lies.
 *
 *   - gated by `run.control` (the dedicated agent-command permission);
 *   - only when the task is agent-ready (has a checkable definition of done —
 *     the same gate the scheduler enforces, so a click can't be rejected);
 *   - only when there's no live run already (a running / parked run owns the
 *     task — ClaimLock covers that state);
 *   - never on DONE.
 *
 * `data-no-dnd` keeps a click from starting a drag (the board's PointerSensor
 * skips these), and stopPropagation keeps it from opening the task.
 */
export function CardRunButton({ task }: { task: any }) {
  // Same eligibility model the task-detail panel uses — one source of truth for
  // "is this runnable?" so the affordance never disagrees across surfaces. On
  // the calm board we still HIDE when not dispatchable (the detail panel shows
  // the reason instead); the shared helper keeps the *decision* identical.
  const { canDispatch } = evaluateRunEligibility(task);
  const start = useStartTaskRun(task.id);
  if (!canDispatch) return null;

  return (
    <Can permissions={['run.control']}>
      <button
        type="button"
        data-no-dnd
        onClick={(e) => { e.stopPropagation(); if (!start.isPending) start.mutate(); }}
        disabled={start.isPending}
        title="Run this task with an agent"
        aria-label="Run this task with an agent"
        className={cn(
          'absolute top-1.5 right-1.5 z-20 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5',
          'text-[10px] font-semibold border border-emerald-300/70 dark:border-emerald-500/30',
          'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
          'shadow-sm hover:bg-emerald-100 dark:hover:bg-emerald-500/20',
          // Hover-reveal so the board stays calm; focus-visible keeps it
          // keyboard-reachable.
          'opacity-0 group-hover/card:opacity-100 focus-visible:opacity-100 transition-opacity',
          'disabled:opacity-50',
        )}
      >
        <Play size={9} className={cn(start.isPending && 'animate-pulse')} />
        {start.isPending ? 'Starting…' : 'Run'}
      </button>
    </Can>
  );
}

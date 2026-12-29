import { Bot } from 'lucide-react';
import { cn } from '@/lib/cn';

/* Claim lock — the human↔agent harmony cue. While an agent run is live on
   this task, a corner badge says who "owns" it right now, so a human never
   silently grabs a card an agent is working. RUNNING = actively working
   (bot + pulse), AWAITING_INPUT = needs you, AWAITING_REVIEW = ready to
   review. Terminal/idle runs show nothing. */
export function ClaimLock({ task }: { task: any }) {
  const rs = task.latestRun?.status;
  const lock =
    rs === 'RUNNING' ? { label: 'Agent working', cls: 'bg-brand-500/10 text-brand-600 dark:text-brand-300', dot: 'bg-brand-500 animate-pulse', bot: true }
    : rs === 'AWAITING_INPUT' ? { label: 'Needs you', cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300', dot: 'bg-amber-500 animate-pulse', bot: false }
    : rs === 'AWAITING_REVIEW' ? { label: 'Review', cls: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300', dot: 'bg-emerald-500', bot: false }
    : rs === 'PAUSED' ? { label: 'Paused', cls: 'bg-surface-muted text-content-muted', dot: 'bg-content-muted', bot: true }
    : null;
  if (!lock) return null;
  return (
    <span className={cn('absolute top-1.5 right-2 inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-[0.08em]', lock.cls)}>
      {lock.bot ? <Bot size={9} /> : <span className={cn('h-1.5 w-1.5 rounded-full', lock.dot)} />}
      {lock.label}
    </span>
  );
}

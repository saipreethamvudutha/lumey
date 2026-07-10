import { cn } from '@/lib/cn';

type DisplayedUser = { name: string; isAnonymous: boolean } | null;

/* Footer: driver → executor pair + sprint. Agent identity masked for clients. */
export function CardFooter({
  task,
  displayedAssignee,
  displayedDriver,
  showDriverPair,
}: {
  task: any;
  displayedAssignee: DisplayedUser;
  displayedDriver: DisplayedUser;
  showDriverPair: boolean;
}) {
  if (!(displayedAssignee || displayedDriver || task.sprint)) return null;
  return (
    <div className="flex items-center justify-between mt-1">
      {(displayedAssignee || displayedDriver) ? (
        <div className="flex items-center gap-1.5 min-w-0">
          {/* Driver (accountable human) — amber avatar, leads the pair. */}
          {showDriverPair && (
            <span className="flex items-center gap-1 shrink-0" title={`Driver: ${displayedDriver!.name}`}>
              <div className="w-5 h-5 rounded-full bg-gradient-to-br from-amber-400 to-amber-600 flex items-center justify-center text-[10px] font-semibold text-white shrink-0">
                {displayedDriver!.isAnonymous ? '∗' : displayedDriver!.name.charAt(0).toUpperCase()}
              </div>
              {displayedAssignee && <span className="text-[10px] text-content-muted" aria-hidden>→</span>}
            </span>
          )}
          {displayedAssignee && (
            <>
              <div className={cn(
                'w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-semibold text-white shrink-0',
                displayedAssignee.isAnonymous
                  ? 'bg-gradient-to-br from-slate-400 to-slate-600'
                  : 'bg-gradient-to-br from-brand-400 to-brand-600',
              )}
              title={`Executor: ${displayedAssignee.name}`}>
                {displayedAssignee.isAnonymous ? '∗' : displayedAssignee.name.charAt(0).toUpperCase()}
              </div>
              <span className="text-[10px] text-content-secondary truncate">{displayedAssignee.name}</span>
            </>
          )}
          {!displayedAssignee && showDriverPair && (
            <span className="text-[10px] text-content-secondary truncate">{displayedDriver!.name}</span>
          )}
        </div>
      ) : <span />}
      {task.sprint && (
        <span className="text-[9px] text-content-muted shrink-0">Sprint {task.sprint.number}</span>
      )}
    </div>
  );
}

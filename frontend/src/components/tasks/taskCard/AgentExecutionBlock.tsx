import { Bot, GitPullRequest } from 'lucide-react';
import { cn } from '@/lib/cn';
import { AgentThinking } from '../AgentThinking';
import { RunChip } from './RunChip';
import { RUN_STATUS, PR_STATE, AUTONOMY } from './helpers';

/* Agentic execution block (reference layout): labeled PR / Model rows,
   then the run-status chip that opens the BOARD-SIDE run drawer — the
   operator inspects a run without leaving the kanban. Only present for
   agent-visible viewers (backend nulls latestRun otherwise). */
export function AgentExecutionBlock({ task }: { task: any }) {
  if (!(task.latestRun && RUN_STATUS[task.latestRun.status])) return null;
  return (
    <div className="mb-2 space-y-1">
      {task.latestRun.pullRequest && PR_STATE[task.latestRun.pullRequest.state] && (
        <div className="flex items-center gap-2 text-[10px]">
          <span className="w-9 shrink-0 text-content-muted">PR</span>
          <a
            href={task.latestRun.pullRequest.url}
            target="_blank"
            rel="noopener noreferrer"
            data-no-dnd
            onClick={(e) => e.stopPropagation()}
            className="inline-flex items-center gap-1 font-medium text-content-secondary hover:underline"
          >
            <GitPullRequest size={10} />
            {task.latestRun.pullRequest.number ? `#${task.latestRun.pullRequest.number}` : 'PR'}
          </a>
          <span className={cn('rounded px-1 py-0.5 text-[8.5px] font-semibold', PR_STATE[task.latestRun.pullRequest.state].chip ?? PR_STATE[task.latestRun.pullRequest.state].text)}>
            {PR_STATE[task.latestRun.pullRequest.state].label}
          </span>
        </div>
      )}
      {task.latestRun.model && (
        <div className="flex items-center gap-2 text-[10px]">
          <span className="w-9 shrink-0 text-content-muted">Model</span>
          <span className="truncate font-mono text-[9.5px] text-content-secondary" title={task.latestRun.model}>{task.latestRun.model}</span>
        </div>
      )}
      {typeof task.agentCount === 'number' && task.agentCount > 0 && (
        <div className="flex items-center gap-2 text-[10px]">
          <span className="w-9 shrink-0 text-content-muted">Agents</span>
          <span className="flex items-center gap-1">
            <span className="flex -space-x-1.5">
              {Array.from({ length: Math.min(task.agentCount, 3) }).map((_, i) => (
                <span key={i} className="flex h-4 w-4 items-center justify-center rounded-full bg-gradient-to-br from-brand-400 to-brand-600 ring-2 ring-surface">
                  <Bot size={9} className="text-white" />
                </span>
              ))}
            </span>
            <span className="text-content-secondary">{task.agentCount}</span>
          </span>
        </div>
      )}
      {/* Reasoning strip — while the agent is live, show WHAT it's doing
          right now (its latest step), or the breathing "working" indicator
          between steps. This is the card-level "live transcript" glance so a
          human never has to open the drawer to know the run isn't frozen. */}
      {task.latestRun.status === 'RUNNING' && (
        <div className="flex items-center gap-1.5 rounded-md bg-accent-soft/40 px-2 py-1" data-no-dnd>
          {task.latestRun.latestStep?.title ? (
            <>
              <span className="agent-breathe grid h-3.5 w-3.5 shrink-0 place-items-center rounded-full bg-accent-soft text-accent">
                <Bot size={9} />
              </span>
              <span className="truncate text-[10px] text-content-secondary" title={task.latestRun.latestStep.title}>
                {task.latestRun.latestStep.title}
              </span>
            </>
          ) : (
            <AgentThinking className="text-[10px]" />
          )}
        </div>
      )}
      <div className="flex items-center gap-2 pt-0.5">
        <RunChip task={task} />
        {task.latestRun.autonomyMode && AUTONOMY[task.latestRun.autonomyMode] && (
          <span
            className={cn('inline-flex items-center rounded px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-[0.06em]', AUTONOMY[task.latestRun.autonomyMode].cls)}
            title={AUTONOMY[task.latestRun.autonomyMode].title}
          >
            {AUTONOMY[task.latestRun.autonomyMode].label}
          </span>
        )}
      </div>
    </div>
  );
}

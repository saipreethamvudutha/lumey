import { useState } from 'react';
import { Link } from 'react-router-dom';
import { X, Pause, Play, Square, Bot, ExternalLink, AlertTriangle, Undo2 } from 'lucide-react';
import { useRunDrawerStore, type RunDrawerTarget } from '@/stores/runDrawerStore';
import { useTaskRun, usePauseTaskRun, useResumeTaskRun, useCancelTaskRun, useRollbackTaskRun } from '@/hooks/useAgentRuns';
import { useRunStream } from '@/hooks/useRunStream';
import { RunReceiptPanel } from '@/components/tasks/RunReceiptPanel';
import { RunPolicyPanel } from '@/components/tasks/RunPolicyPanel';
import { RunTranscriptPanel } from '@/components/tasks/RunTranscriptPanel';
import { AgentThinking } from '@/components/tasks/AgentThinking';
import { SdlcPipeline } from '@/components/tasks/SdlcPipeline';
import { formatRelative } from '@/lib/formatters';
import { useConfirm } from '@/components/ui';
import { cn } from '@/lib/cn';

/**
 * The board-side run drawer (reference-image UX): a fixed right panel over
 * the kanban that shows the selected run's control plane — status header,
 * task link, the step timeline, receipt verification, governance policy,
 * and the delivery pipeline — with Pause/Stop controls for live runs.
 * All content reuses the task-detail trust panels, so the two surfaces can
 * never drift.
 */
const STATUS_TONE: Record<string, { label: string; cls: string }> = {
  RUNNING: { label: 'Running', cls: 'text-accent' },
  QUEUED: { label: 'Queued', cls: 'text-content-secondary' },
  PAUSED: { label: 'Paused', cls: 'text-amber-600 dark:text-amber-400' },
  AWAITING_INPUT: { label: 'Waiting on you', cls: 'text-amber-600 dark:text-amber-400' },
  AWAITING_REVIEW: { label: 'Awaiting review', cls: 'text-amber-600 dark:text-amber-400' },
  BLOCKED: { label: 'Blocked', cls: 'text-rose-600 dark:text-rose-400' },
  SUCCEEDED: { label: 'Succeeded', cls: 'text-emerald-600 dark:text-emerald-400' },
  FAILED: { label: 'Failed', cls: 'text-rose-600 dark:text-rose-400' },
  CANCELLED: { label: 'Cancelled', cls: 'text-content-muted' },
};

export function RunDrawer() {
  const { target, close } = useRunDrawerStore();
  if (!target) return null;
  return <DrawerBody key={target.runId} target={target} onClose={close} />;
}


type DrawerTab = 'overview' | 'logs' | 'artifacts';

function DrawerBody({ target, onClose }: { target: RunDrawerTarget; onClose: () => void }) {
  const { taskId, runId } = target;
  const [tab, setTab] = useState<DrawerTab>('overview');
  const { data: run } = useTaskRun(taskId, runId);
  const pause = usePauseTaskRun(taskId);
  const resume = useResumeTaskRun(taskId);
  const cancel = useCancelTaskRun(taskId);
  const confirm = useConfirm();
  const live = run?.status === 'RUNNING';
  const terminal = run ? ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(run.status) : false;
  // The "Live" badge must mean live: subscribe to the run's SSE stream so the
  // timeline/status move in real time while the drawer is open (the 5s poll
  // in useTaskRun is the fallback when SSE drops).
  const { liveAssistantText } = useRunStream(taskId, runId, { enabled: !terminal });
  const tone = run ? STATUS_TONE[run.status] : null;
  const actionError = pause.error ?? resume.error ?? cancel.error;

  const stop = async () => {
    if (await confirm({
      title: 'Stop this run?',
      body: 'The run is cancelled and its worktree is cleaned up. The task itself is untouched.',
      confirmLabel: 'Stop run', cancelLabel: 'Keep running', tone: 'danger',
    })) cancel.mutate(runId);
  };

  const rollback = useRollbackTaskRun(taskId);
  const [rollbackNote, setRollbackNote] = useState<string | null>(null);
  const doRollback = async () => {
    if (!(await confirm({
      title: 'Roll back this run\u2019s work?',
      body: 'Deletes the run\u2019s local commit branch and WIP snapshot — the work is discarded. A pushed branch or open PR is NOT touched; close those on GitHub. This cannot be undone.',
      confirmLabel: 'Roll back', cancelLabel: 'Keep the work', tone: 'danger',
    }))) return;
    try {
      const result = await rollback.mutateAsync(runId);
      setRollbackNote(result.remoteNote ?? 'Work rolled back.');
    } catch (err) {
      setRollbackNote(err instanceof Error ? err.message : 'Rollback failed.');
    }
  };

  return (
    <aside
      className="fixed right-0 top-14 bottom-0 z-40 flex w-full max-w-[380px] flex-col border-l border-line bg-surface shadow-2xl [[aria-modal]_&]:top-0"
      role="dialog"
      aria-label="Run detail"
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="font-mono text-[13.5px] font-semibold text-content">Run #{runId.slice(0, 6)}</h2>
            {live && (
              <span className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-accent">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" /> Live
              </span>
            )}
          </div>
          {run && (
            <p className={cn('mt-0.5 text-[11.5px] font-medium', tone?.cls)}>
              {tone?.label}
              {run.startedAt && <span className="ml-1.5 font-normal text-content-muted">started {formatRelative(run.startedAt)}</span>}
            </p>
          )}
        </div>
        <button onClick={onClose} className="rounded p-1.5 text-content-muted transition-colors hover:bg-surface-muted hover:text-content" aria-label="Close run drawer">
          <X size={15} />
        </button>
      </div>

      {/* Tabs — reference drawer: Overview | Logs | Artifacts */}
      <div className="flex gap-0.5 border-b border-line px-3 pt-1.5">
        {([['overview', 'Overview'], ['logs', 'Logs'], ['artifacts', 'Artifacts']] as [DrawerTab, string][]).map(([id, label]) => (
          <button
            key={id}
            onClick={() => setTab(id)}
            className={cn(
              'rounded-t-md px-2.5 py-1.5 text-[11.5px] font-medium transition-colors',
              tab === id
                ? 'border-b-2 border-accent text-content'
                : 'text-content-muted hover:text-content',
            )}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Body */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
        {tab === 'logs' ? (
          /* The durable model transcript — the run's ground truth. */
          <>
            <RunTranscriptPanel taskId={taskId} runId={runId} enabled live={!terminal} liveTail={terminal ? undefined : liveAssistantText || undefined} />
            <p className="rounded-md border border-dashed border-line py-4 text-center text-[11px] text-content-muted only:block hidden">
              No conversation recorded yet — the transcript appears once the agent loop starts talking to the model.
            </p>
          </>
        ) : tab === 'artifacts' ? (
          /* What the run produced: commits → PR → checks, and the receipt. */
          <>
            <SdlcPipeline taskId={taskId} runId={runId} enabled />
            <RunReceiptPanel taskId={taskId} runId={runId} enabled />
          </>
        ) : (
        <>
        {/* Why it failed — a bare "Failed" pill with no reason is a dead end. */}
        {run?.status === 'FAILED' && run.error && (
          <div className="flex items-start gap-2 rounded-md border border-rose-200 bg-rose-50 px-2.5 py-2 text-[11.5px] text-rose-800 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
            <AlertTriangle size={13} className="mt-0.5 shrink-0" />
            <p className="min-w-0 break-words">{run.error}</p>
          </div>
        )}
        {run?.status === 'AWAITING_REVIEW' && run.summary && /token budget|step ceiling/i.test(run.summary) && (
          <div className="rounded-md border border-amber-300/60 bg-amber-50 px-2.5 py-2 text-[11.5px] text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
            <p className="font-semibold">Run stopped at its budget ceiling</p>
            <p className="mt-0.5">
              The work so far is preserved and parked for your review — nothing was lost. To let this agent run
              longer, raise its token/step ceilings in{' '}
              <Link to="/governance" className="font-semibold underline">Governance</Link>, then re-engage the run.
            </p>
          </div>
        )}
        {run?.status === 'AWAITING_INPUT' && target.projectId && (
          <div className="rounded-md border border-amber-300/60 bg-amber-50 px-2.5 py-2 text-[11.5px] text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
            The agent is waiting on you — answer its question or decide the approval in the{' '}
            <Link to={`/projects/${target.projectId}/tasks/${taskId}`} className="font-semibold underline">full run view</Link>.
          </div>
        )}

        {/* Handoff packet — the agent's structured brief to a reviewer. The most
            useful thing on the page once a run lands for review, so it sits above
            the raw timeline. */}
        {run?.handoff && (
          <section className="rounded-md border border-accent/30 bg-accent-soft/30 px-2.5 py-2">
            <h3 className="mb-1 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-accent">
              <Bot size={12} /> Agent handoff
            </h3>
            <p className="text-[11.5px] leading-relaxed text-content">{run.handoff.whatChanged}</p>
            {run.handoff.unsure.length > 0 && (
              <div className="mt-1.5">
                <p className="text-[9.5px] font-semibold uppercase tracking-[0.06em] text-amber-700 dark:text-amber-400">Double-check</p>
                <ul className="mt-0.5 list-disc space-y-0.5 pl-4 text-[11px] text-content-secondary">
                  {run.handoff.unsure.map((u, i) => <li key={i}>{u}</li>)}
                </ul>
              </div>
            )}
            {run.handoff.needs.length > 0 && (
              <div className="mt-1.5">
                <p className="text-[9.5px] font-semibold uppercase tracking-[0.06em] text-content-muted">Needs from you</p>
                <ul className="mt-0.5 list-disc space-y-0.5 pl-4 text-[11px] text-content-secondary">
                  {run.handoff.needs.map((n, i) => <li key={i}>{n}</li>)}
                </ul>
              </div>
            )}
            {run.handoff.nextAction && (
              <p className="mt-1.5 rounded bg-surface px-2 py-1 text-[11px] text-content">
                <span className="font-semibold text-content-secondary">Next: </span>{run.handoff.nextAction}
              </p>
            )}
          </section>
        )}

        {/* Task context — keep the board in view, offer the deep view. */}
        <div className="rounded-md border border-line bg-surface-muted/40 px-2.5 py-2">
          <p className="text-[9.5px] font-semibold uppercase tracking-[0.08em] text-content-muted">
            Task{target.taskRef ? ` · ${target.taskRef}` : ''}
          </p>
          {target.projectId ? (
            <Link to={`/projects/${target.projectId}/tasks/${taskId}`} className="mt-0.5 line-clamp-2 block text-[12px] font-medium text-content hover:text-accent">
              {target.taskTitle ?? 'Open task'}
            </Link>
          ) : (
            <p className="mt-0.5 line-clamp-2 text-[12px] font-medium text-content">{target.taskTitle ?? '—'}</p>
          )}
        </div>

        {run?.model && (
          <p className="flex items-center gap-1.5 text-[11px] text-content-secondary">
            <Bot size={12} className="text-content-muted" /> Model <span className="font-mono text-content">{run.model}</span>
          </p>
        )}

        {/* Run timeline — the step trace, exactly like the reference. */}
        <section>
          <h3 className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-content-secondary">Run timeline</h3>
          {!run?.steps?.length ? (
            live
              ? <div className="rounded-md border border-dashed border-line py-4 text-center"><AgentThinking label="Agent is starting" className="justify-center" /></div>
              : <p className="rounded-md border border-dashed border-line py-4 text-center text-[11px] text-content-muted">No steps recorded yet.</p>
          ) : (
            <ol className="space-y-0.5">
              {run.steps.slice(-10).map((s) => (
                <li key={s.id} className="flex items-baseline gap-2 text-[11px]">
                  <span className="w-12 shrink-0 font-mono text-[9.5px] tabular-nums text-content-muted">
                    {s.startedAt.slice(11, 19)}
                  </span>
                  <span className={cn(
                    'mt-[3px] h-1.5 w-1.5 shrink-0 self-center rounded-full',
                    s.status === 'SUCCEEDED' ? 'bg-emerald-500' : s.status === 'FAILED' ? 'bg-rose-500' : 'bg-accent',
                  )} />
                  <span className="min-w-0 flex-1 truncate text-content-secondary" title={s.title}>{s.title}</span>
                </li>
              ))}
              {/* Thinking cue between steps — the agent is still working. */}
              {live && (
                <li className="flex items-baseline gap-2 pt-0.5">
                  <span className="w-12 shrink-0" />
                  <AgentThinking label="Thinking" />
                </li>
              )}
            </ol>
          )}
        </section>

        {/* Receipt verification + governance — the trust panels. */}
        <RunReceiptPanel taskId={taskId} runId={runId} enabled />
        {run?.agentId && <RunPolicyPanel agentId={run.agentId} enabled />}

        {target.projectId && (
          <Link
            to={`/projects/${target.projectId}/tasks/${taskId}`}
            className="inline-flex items-center gap-1 text-[10.5px] font-medium text-accent hover:underline"
          >
            Open full run view <ExternalLink size={10} />
          </Link>
        )}
        </>
        )}
      </div>

      {/* Footer controls — pause / resume / stop for non-terminal runs. Stop is
          offered for every non-terminal state (the lifecycle allows → CANCELLED
          from all of them), so a run parked on input or blocked can be killed
          from the drawer; Pause stays gated to a live RUNNING run. */}
      {run && !terminal && (
        <div className="border-t border-line px-4 py-2.5">
        {actionError && (
          <p className="mb-2 text-[11px] text-rose-600 dark:text-rose-400">
            {actionError instanceof Error ? actionError.message : 'The action failed — the run may have just changed state.'}
          </p>
        )}
        <div className="flex items-center gap-2">
          {live && (
            <button
              onClick={() => pause.mutate(runId)}
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border border-line bg-surface px-3 py-1.5 text-[12px] font-medium text-content transition-colors hover:bg-surface-muted"
            >
              <Pause size={13} /> Pause run
            </button>
          )}
          {run?.status === 'PAUSED' && (
            <button
              onClick={() => resume.mutate(runId)}
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border border-line bg-surface px-3 py-1.5 text-[12px] font-medium text-content transition-colors hover:bg-surface-muted"
            >
              <Play size={13} /> Resume run
            </button>
          )}
          <button
            onClick={() => void stop()}
            className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border border-rose-200 bg-rose-50 px-3 py-1.5 text-[12px] font-medium text-rose-700 transition-colors hover:bg-rose-100 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-400 dark:hover:bg-rose-500/20"
          >
            <Square size={12} /> Stop run
          </button>
        </div>
        </div>
      )}

      {/* Undo — discard a finished / review-parked run's local work product
          (commit branch + WIP snapshot). Local-only by design: a pushed
          branch/PR is left for a human to close on GitHub, and we say so. */}
      {run && (terminal || run.status === 'AWAITING_REVIEW') && (
        <div className="border-t border-line px-4 py-2.5">
          {rollbackNote && (
            <p className="mb-2 text-[11px] text-amber-700 dark:text-amber-400">{rollbackNote}</p>
          )}
          <button
            onClick={() => void doRollback()}
            disabled={rollback.isPending}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-line bg-surface px-3 py-1.5 text-[12px] font-medium text-content transition-colors hover:bg-surface-muted disabled:opacity-60"
          >
            <Undo2 size={13} /> {rollback.isPending ? 'Rolling back…' : 'Roll back work'}
          </button>
        </div>
      )}
    </aside>
  );
}

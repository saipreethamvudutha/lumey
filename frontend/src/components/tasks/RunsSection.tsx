import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Bot,
  Play,
  Pause,
  ChevronRight,
  ChevronDown,
  ListChecks,
  Pencil,
  FlaskConical,
  GitPullRequest,
  Terminal,
  Wrench,
  Radio,
  MessageCircleQuestion,
  ShieldAlert,
  Check,
  X,
  Cpu,
  Clock,
} from 'lucide-react';
import { Button } from '@/components/ui';
import {
  useTaskRuns,
  useTaskRun,
  useStartTaskRun,
  useCancelTaskRun,
  usePauseTaskRun,
  useResumeTaskRun,
  useRunClarifications,
  useAnswerClarification,
  useRunApprovals,
  useDecideRunApproval,
} from '@/hooks/useAgentRuns';
import { useRunStream } from '@/hooks/useRunStream';
import { Can } from '@/components/auth/Can';
import { AgentThinking } from '@/components/tasks/AgentThinking';
import { SdlcPipeline } from '@/components/tasks/SdlcPipeline';
import { RunReceiptPanel } from '@/components/tasks/RunReceiptPanel';
import { RunTranscriptPanel } from '@/components/tasks/RunTranscriptPanel';
import { RunPolicyPanel } from '@/components/tasks/RunPolicyPanel';
import type { RunStatus, AgentRunSummary } from '@/api/agentRuns';
import { evaluateRunEligibility } from '@/lib/runEligibility';
import { formatRelative } from '@/lib/formatters';
import { cn } from '@/lib/cn';

const STATUS: Record<RunStatus, { label: string; dot: string; text: string }> = {
  QUEUED: { label: 'Queued', dot: 'bg-gray-400', text: 'text-content-secondary' },
  RUNNING: { label: 'Running', dot: 'bg-blue-500 animate-pulse', text: 'text-blue-600 dark:text-blue-400' },
  PAUSED: { label: 'Paused', dot: 'bg-indigo-400', text: 'text-indigo-600 dark:text-indigo-400' },
  AWAITING_REVIEW: { label: 'Awaiting review', dot: 'bg-amber-500', text: 'text-amber-600 dark:text-amber-400' },
  AWAITING_INPUT: { label: 'Needs input', dot: 'bg-amber-500', text: 'text-amber-600 dark:text-amber-400' },
  BLOCKED: { label: 'Blocked', dot: 'bg-rose-500', text: 'text-rose-600 dark:text-rose-400' },
  SUCCEEDED: { label: 'Succeeded', dot: 'bg-emerald-500', text: 'text-emerald-600 dark:text-emerald-400' },
  FAILED: { label: 'Failed', dot: 'bg-rose-500', text: 'text-rose-600 dark:text-rose-400' },
  CANCELLED: { label: 'Cancelled', dot: 'bg-gray-400', text: 'text-content-secondary' },
};

const STEP_ICON: Record<string, typeof ListChecks> = {
  PLAN: ListChecks,
  EDIT: Pencil,
  TEST: FlaskConical,
  REVIEW_REQUEST: GitPullRequest,
  COMMAND: Terminal,
  TOOL_CALL: Wrench,
};

const TERMINAL: RunStatus[] = ['SUCCEEDED', 'FAILED', 'CANCELLED'];

/** Human run duration from timestamps; "live" while a run is still going. */
function runDuration(startedAt: string | null, endedAt: string | null, active: boolean): string {
  if (!startedAt) return active ? 'starting…' : '—';
  const end = endedAt ? new Date(endedAt).getTime() : Date.now();
  const s = Math.max(0, Math.round((end - new Date(startedAt).getTime()) / 1000));
  const body = s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
  return endedAt ? body : `${body} · live`;
}

function StatusPill({ status }: { status: RunStatus }) {
  const s = STATUS[status];
  return (
    <span className={cn('inline-flex items-center gap-1.5 text-[11px] font-medium', s.text)}>
      <span className={cn('h-1.5 w-1.5 rounded-full', s.dot)} />
      {s.label}
    </span>
  );
}

/**
 * The agent's open question, with an answer box. Shown when a run is parked on
 * AWAITING_INPUT: the agent called `ask_human`, and sending an answer resumes
 * the run live. Only one question is ever open at a time (the loop parks the
 * instant it asks), so we surface the first PENDING one.
 */
function ClarificationPanel({ taskId, runId }: { taskId: string; runId: string }) {
  const { data: clarifications } = useRunClarifications(taskId, runId, { enabled: true });
  const answer = useAnswerClarification(taskId, runId);
  const [text, setText] = useState('');
  const pending = clarifications?.find((c) => c.status === 'PENDING');
  if (!pending) return null;

  const send = () => {
    const trimmed = text.trim();
    if (!trimmed) return;
    answer.mutate({ clarificationId: pending.id, answer: trimmed }, { onSuccess: () => setText('') });
  };

  return (
    <div className="mt-2 rounded-md border border-amber-300/70 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/[0.08] p-2.5">
      <div className="flex items-start gap-2">
        <MessageCircleQuestion size={14} className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" />
        <div className="min-w-0 flex-1">
          <p className="text-[10px] font-semibold uppercase tracking-[0.08em] text-amber-600 dark:text-amber-400">
            Agent needs your input
          </p>
          <p className="mt-0.5 whitespace-pre-wrap text-[12px] text-content">{pending.question}</p>
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') send();
            }}
            rows={2}
            placeholder="Type your answer… (⌘/Ctrl+Enter to send)"
            className="mt-2 w-full resize-y rounded border border-line bg-surface px-2 py-1.5 text-[12px] text-content placeholder:text-content-muted focus:outline-none focus:ring-1 focus:ring-amber-400"
          />
          <div className="mt-1.5 flex justify-end">
            <Button size="xs" variant="primary" loading={answer.isPending} disabled={!text.trim()} onClick={send}>
              Send answer
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * A pending approval checkpoint, with Approve / Reject (+ optional reason).
 * Shown when a run is parked on AWAITING_INPUT because the agent attempted a
 * high-risk action (e.g. `open_pr`): approving lets it proceed, rejecting refuses
 * it and feeds the reason back to the agent. Both resume the run live.
 */
function ApprovalPanel({ taskId, runId }: { taskId: string; runId: string }) {
  const { data: approvals } = useRunApprovals(taskId, runId, { enabled: true });
  const decide = useDecideRunApproval(taskId, runId);
  const [reason, setReason] = useState('');
  const pending = approvals?.find((a) => a.status === 'PENDING');
  if (!pending) return null;

  return (
    <div className="mt-2 rounded-md border border-blue-300/70 dark:border-blue-500/30 bg-blue-50 dark:bg-blue-500/[0.08] p-2.5">
      <div className="flex items-start gap-2">
        <ShieldAlert size={14} className="mt-0.5 shrink-0 text-blue-600 dark:text-blue-400" />
        <div className="min-w-0 flex-1">
          <p className="text-[10px] font-semibold uppercase tracking-[0.08em] text-blue-600 dark:text-blue-400">
            Approval needed
          </p>
          <p className="mt-0.5 text-[12px] text-content">{pending.summary}</p>
          {pending.detail && (
            <p className="mt-1 max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-[11.5px] text-content-secondary">{pending.detail}</p>
          )}
          <input
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Reason (optional; sent to the agent on reject)"
            className="mt-2 w-full rounded border border-line bg-surface px-2 py-1.5 text-[12px] text-content placeholder:text-content-muted focus:outline-none focus:ring-1 focus:ring-blue-400"
          />
          <div className="mt-1.5 flex justify-end gap-2">
            <Button
              size="xs"
              variant="ghost"
              leadingIcon={<X size={12} />}
              loading={decide.isPending && decide.variables?.approved === false}
              onClick={() => decide.mutate({ approvalId: pending.id, approved: false, reason: reason.trim() || undefined })}
            >
              Reject
            </Button>
            <Button
              size="xs"
              variant="primary"
              leadingIcon={<Check size={12} />}
              loading={decide.isPending && decide.variables?.approved === true}
              onClick={() => decide.mutate({ approvalId: pending.id, approved: true, reason: reason.trim() || undefined })}
            >
              Approve
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

function RunRow({
  taskId,
  run,
  open,
  onToggle,
}: {
  taskId: string;
  run: AgentRunSummary;
  open: boolean;
  onToggle: () => void;
}) {
  const { data: detail, isLoading } = useTaskRun(taskId, open ? run.id : null);
  const cancel = useCancelTaskRun(taskId);
  const pause = usePauseTaskRun(taskId);
  const resume = useResumeTaskRun(taskId);
  const active = !TERMINAL.includes(run.status);

  // Live trace: while this run is open AND still active, stream its facts. The
  // stream invalidates the queries above (so steps/status refetch live) and
  // surfaces the newest status instantly for the pill.
  const { connected, liveStatus } = useRunStream(taskId, run.id, { enabled: open && active });
  const shownStatus = liveStatus ?? run.status;

  return (
    <div className="rounded-md border border-line bg-surface-raised">
      <button
        onClick={onToggle}
        className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-surface-muted dark:hover:bg-white/[0.02] rounded-md"
      >
        {open ? <ChevronDown size={13} className="text-content-muted" /> : <ChevronRight size={13} className="text-content-muted" />}
        <StatusPill status={shownStatus} />
        {open && connected && active && (
          <span className="inline-flex items-center gap-1 text-[10px] font-medium text-emerald-500" title="Streaming live">
            <Radio size={10} className="animate-pulse" /> live
          </span>
        )}
        <span className="ml-auto text-[11px] text-content-secondary">
          {formatRelative(run.createdAt)}
        </span>
      </button>

      {open && (
        <div className="px-3 pb-3 pt-1 border-t border-line">
          {isLoading ? (
            <div className="h-4 mt-2 w-32 bg-surface-muted dark:bg-white/[0.04] rounded animate-pulse" />
          ) : detail ? (
            <>
              {/* Run header — the control-plane summary line: model + duration.
                  Status lives in the pill above; the panels below carry policy,
                  SDLC, receipt, and the raw transcript. */}
              <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md border border-line bg-gray-50/70 dark:bg-white/[0.02] px-2.5 py-1.5 text-[11px]">
                <span className="inline-flex items-center gap-1.5 text-content-secondary">
                  <Cpu size={12} className="text-content-muted" />
                  <span className="font-mono text-content">{detail.model ?? 'no model'}</span>
                </span>
                <span className="inline-flex items-center gap-1.5 text-content-secondary">
                  <Clock size={12} className="text-content-muted" />
                  {runDuration(detail.startedAt, detail.endedAt, active)}
                </span>
              </div>

              <ol className="mt-2 space-y-1.5">
                {detail.steps.map((step) => {
                  const Icon = STEP_ICON[step.type] ?? Wrench;
                  return (
                    <li key={step.id} className="flex items-start gap-2 text-[12px]">
                      <Icon size={13} className="mt-0.5 shrink-0 text-content-secondary" />
                      <div className="min-w-0">
                        <span className="text-content">{step.title}</span>
                        {step.detail && (
                          <span className="block text-[11px] text-content-secondary">
                            {step.detail}
                          </span>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ol>
              {active && shownStatus === 'RUNNING' && (
                <div className="mt-1.5"><AgentThinking label="Thinking" /></div>
              )}
              {detail.summary && (
                <p className="mt-2 text-[11px] italic text-content-secondary">
                  {detail.summary}
                </p>
              )}
              {shownStatus === 'AWAITING_REVIEW' && detail.summary && /token budget|step ceiling/i.test(detail.summary) && (
                <p className="mt-2 rounded-md border border-amber-300/60 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
                  Stopped at its budget ceiling — work preserved. Raise the agent's token/step limits in{' '}
                  <Link to="/governance" className="font-semibold underline">Governance</Link> to let it run longer.
                </p>
              )}
              {shownStatus === 'FAILED' && detail.error && (
                <p className="mt-2 rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-800 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
                  {detail.error}
                </p>
              )}
              <RunPolicyPanel agentId={run.agentId} enabled={open} />
              <SdlcPipeline taskId={taskId} runId={run.id} enabled={open} />
              <RunReceiptPanel taskId={taskId} runId={run.id} enabled={open} />
              <RunTranscriptPanel taskId={taskId} runId={run.id} enabled={open} live={active} />
              {shownStatus === 'AWAITING_INPUT' && (
                <>
                  <ClarificationPanel taskId={taskId} runId={run.id} />
                  <ApprovalPanel taskId={taskId} runId={run.id} />
                </>
              )}
              {(pause.error ?? resume.error ?? cancel.error) && (
                <p className="mt-2 text-[11px] text-rose-500">
                  {((pause.error ?? resume.error ?? cancel.error) as { response?: { data?: { error?: { message?: string } } } })
                    ?.response?.data?.error?.message ?? 'The action failed — the run may have just changed state.'}
                </p>
              )}
              {active && (
                <div className="mt-2 flex items-center gap-2">
                  {shownStatus === 'RUNNING' && (
                    <Button
                      variant="ghost"
                      size="xs"
                      leadingIcon={<Pause size={12} />}
                      loading={pause.isPending}
                      onClick={() => pause.mutate(run.id)}
                    >
                      Pause
                    </Button>
                  )}
                  {shownStatus === 'PAUSED' && (
                    <Button
                      variant="ghost"
                      size="xs"
                      leadingIcon={<Play size={12} />}
                      loading={resume.isPending}
                      onClick={() => resume.mutate(run.id)}
                    >
                      Resume
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="xs"
                    loading={cancel.isPending}
                    onClick={() => cancel.mutate(run.id)}
                  >
                    Cancel run
                  </Button>
                </div>
              )}
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}

/**
 * Agent runs for a task — dispatch an agent and watch its run trace (plan,
 * edits, tests, PR/review). Today the run executes via the reference runtime
 * (a deterministic simulator); the in-house runtime slots in behind the same
 * API as it lands.
 */
export function RunsSection({ taskId, task }: { taskId: string; task?: any }) {
  const { data: runs, isLoading } = useTaskRuns(taskId);
  const start = useStartTaskRun(taskId);
  const [openRunId, setOpenRunId] = useState<string | null>(null);
  // One run at a time from the UI: a double-click (or an impatient re-click on
  // a slow network) used to dispatch two parallel runs, two branches, two PRs.
  const hasActiveRun = (runs ?? []).some((r) => !TERMINAL.includes(r.status));

  // Same eligibility model the board card uses — so the detail panel agrees with
  // the card on whether a task is runnable AND explains the same reason when it
  // isn't (readiness / not-Done / one-run-at-a-time), instead of only surfacing
  // it after a rejected click. `runs` is authoritative for the live-run check.
  const eligibility = evaluateRunEligibility(task, { hasActiveRun });

  const startError =
    start.isError && ((start.error as { response?: { data?: { error?: { message?: string } } } })
      ?.response?.data?.error?.message ?? 'Failed to start run');

  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <h3 className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.1em] text-content-secondary">
          <Bot size={11} />
          Agent runs
        </h3>
        {/* Gated on the dedicated agent-control permission (run.control) — the
            server enforces the same gate on every run action; hiding the button
            keeps the UI honest for roles (e.g. CLIENT) that can't launch agents. */}
        <Can permissions={['run.control']}>
          <Button
            variant="secondary"
            size="xs"
            leadingIcon={<Play size={12} />}
            loading={start.isPending}
            disabled={!eligibility.canDispatch}
            title={eligibility.reason ?? undefined}
            onClick={() => start.mutate(undefined, { onSuccess: (run) => setOpenRunId(run.id) })}
          >
            Run with agent
          </Button>
        </Can>
      </div>

      {/* Same reason the card uses to hide its Run button — shown here (where
          there's room) so the operator knows exactly what to fix, not just that
          the button is greyed out. Suppressed while a run is active (that state
          is obvious from the run list below). */}
      {!eligibility.canDispatch && eligibility.reason && !hasActiveRun && (
        <Can permissions={['run.control']}>
          <p className="mb-2 text-[11px] text-content-secondary">{eligibility.reason}</p>
        </Can>
      )}

      {startError && <p className="mb-2 text-[11px] text-rose-500">{startError}</p>}

      {isLoading ? (
        <div className="h-9 bg-surface-muted rounded animate-pulse" />
      ) : !runs || runs.length === 0 ? (
        <p className="text-[12px] text-content-secondary">
          No runs yet. Dispatch an agent to start one.
        </p>
      ) : (
        <div className="space-y-1.5">
          {runs.map((run) => (
            <RunRow
              key={run.id}
              taskId={taskId}
              run={run}
              open={openRunId === run.id}
              onToggle={() => setOpenRunId(openRunId === run.id ? null : run.id)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

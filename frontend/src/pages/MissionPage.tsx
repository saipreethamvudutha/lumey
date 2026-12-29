import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Check, Hand, CircleDashed, Loader2, MessageCircleQuestion, MinusCircle, Pause, Play, Square, UserRound, X } from 'lucide-react';
import { decideMission, getMission, missionAction, takeOverMission, type Agent, type Mission, type MissionStep, type StepStatus } from '@/api/crew';
import { answerClarification, decideRunApproval } from '@/api/agentRuns';
import { AgentPanel } from '@/components/crew/AgentPanel';
import { DiffView } from '@/components/crew/DiffView';
import { Takeover } from '@/components/crew/Takeover';
import { Lumey } from '@/components/crew/Lumey';
import { MissionStage } from '@/components/crew/MissionStage';
import { ErrorNote, MISSION, MissionBadge, useCrew } from '@/components/crew/parts';
import type { ModelRef } from '@/api/oversight';
import { ModelPicker, ModelRuleNote } from '@/components/oversight/parts';
import { MissionChat } from '@/components/tasks/AgentTalk';
import { Button, Input, Textarea, useConfirm } from '@/components/ui';
import { usePermission } from '@/hooks/usePermission';
import { cn } from '@/lib/cn';

const STEP: Record<StepStatus, { Icon: typeof Check; tone: string; label: string }> = {
  PENDING: { Icon: CircleDashed, tone: 'text-content-secondary', label: 'Not started' }, RUNNING: { Icon: Loader2, tone: 'text-accent', label: 'Working' },
  DONE: { Icon: Check, tone: 'text-emerald-600 dark:text-emerald-400', label: 'Done' }, FAILED: { Icon: X, tone: 'text-rose-600 dark:text-rose-400', label: 'Failed' }, SKIPPED: { Icon: MinusCircle, tone: 'text-content-secondary', label: 'Skipped' },
};
const KIND = { PLAN: 'Plan', WORK: 'Build', FIX: 'Fix', REVIEW: 'Review' } as const;
const VERDICT = { approve: 'Approved', request_changes: 'Asked for changes', none: 'No verdict' } as const;

function Panel({ title, children, className }: { title: string; children: React.ReactNode; className?: string }) {
  return <section className={cn('overflow-hidden rounded-xl border border-line bg-surface', className)}><h2 className="border-b border-line px-4 py-2.5 text-sm font-semibold text-content">{title}</h2>{children}</section>;
}

function StepRow({ step, agent }: { step: MissionStep; agent?: Agent }) {
  const asking = step.status === 'RUNNING' && step.runs[0]?.status === 'AWAITING_INPUT';
  const s = asking ? { Icon: MessageCircleQuestion, tone: 'text-amber-700 dark:text-amber-400', label: 'Waiting for you' } : STEP[step.status];
  const tokens = step.runs.reduce((n, r) => n + r.totalTokens, 0);
  const r = step.result;
  return (
    <li className="flex gap-3 px-4 py-3">
      {r.by ? <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-surface-muted text-content-secondary"><UserRound size={18} /></span> : agent && <Lumey character={agent.character} color={agent.color} name={agent.name} size={40} decorative />}
      <div className="min-w-0 flex-1 text-sm">
        <p className="flex flex-wrap items-center gap-x-2"><span className="font-medium text-content">{step.title}</span><span className={cn('inline-flex items-center gap-1 text-xs font-medium', s.tone)}><s.Icon size={13} className={cn(step.status === 'RUNNING' && !asking && 'animate-spin motion-reduce:animate-none')} />{s.label}</span></p>
        <p className="text-xs text-content-secondary">{[r.by ? `${r.by}, by hand` : agent?.name, KIND[step.kind], tokens > 0 && `${tokens.toLocaleString()} tokens`, step.runs.length > 1 && `${step.runs.length} tries`].filter(Boolean).join(' · ')}</p>
        {r.verdict && <p className="mt-1 font-medium text-content">{VERDICT[r.verdict]}</p>}
        {r.report && <p className="mt-1 whitespace-pre-wrap break-words text-content-secondary">{r.report}</p>}
        {!!r.issues?.length && <ul className="mt-1 list-disc pl-5 text-content-secondary">{r.issues.map((i) => <li key={i} className="break-words">{i}</li>)}</ul>}
        {r.unfinished && <p className="mt-1 text-amber-700 dark:text-amber-400">Stopped by a limit before it said it was done.</p>}
        {step.error && step.status !== 'DONE' && <p className="mt-1 break-words text-rose-600 dark:text-rose-400">{step.error}</p>}
      </div>
    </li>
  );
}

/** Questions and approvals from agents that are waiting right now. */
function Asks({ mission, agents, act }: { mission: Mission; agents: Agent[]; act: (fn: () => Promise<unknown>) => void }) {
  const [text, setText] = useState<Record<string, string>>({});
  const waiting = mission.steps.flatMap((s) => (s.runs[0] ? [{ run: s.runs[0], agent: agents.find((a) => a.id === s.agentId) }] : []));
  return <>{waiting.flatMap(({ run, agent }) => [
    ...run.clarifications.map((q) => (
      <form key={q.id} className="rounded-xl border border-amber-400/60 bg-amber-50 p-4 dark:bg-amber-500/10" onSubmit={(e) => { e.preventDefault(); act(() => answerClarification(mission.taskId, run.id, q.id, text[q.id].trim())); }}>
        <p className="text-sm font-semibold text-content">{agent?.name ?? 'An agent'} has a question</p><p className="mt-1 whitespace-pre-wrap text-sm text-content">{q.question}</p>
        <div className="mt-2 flex gap-2"><Input aria-label="Your answer" value={text[q.id] ?? ''} onChange={(e) => setText({ ...text, [q.id]: e.target.value })} /><Button type="submit" disabled={!text[q.id]?.trim()}>Answer</Button></div>
      </form>)),
    ...run.approvals.map((p) => (
      <div key={p.id} className="rounded-xl border border-amber-400/60 bg-amber-50 p-4 dark:bg-amber-500/10">
        <p className="text-sm font-semibold text-content">{agent?.name ?? 'An agent'} asks for permission: {p.summary}</p>
        {p.detail && <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-surface p-2 text-xs text-content">{p.detail}</pre>}
        <div className="mt-2 flex gap-2"><Button size="sm" onClick={() => act(() => decideRunApproval(mission.taskId, run.id, p.id, true))}>Allow once</Button><Button size="sm" variant="secondary" onClick={() => act(() => decideRunApproval(mission.taskId, run.id, p.id, false))}>Refuse</Button></div>
      </div>)),
  ])}</>;
}

export function MissionPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const canRun = usePermission('run.control');
  const { data: crew } = useCrew();
  const { data: m, error } = useQuery({ queryKey: ['mission', id], queryFn: () => getMission(id), refetchInterval: (q) => (q.state.data && MISSION[q.state.data.status].live ? 1_500 : 5_000) });
  const [open, setOpen] = useState<string | null>(null);
  const [model, setModel] = useState<ModelRef | null>(null);
  const [comment, setComment] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const run = useMutation({ mutationFn: (fn: () => Promise<unknown>) => fn(), onMutate: () => setMessage(null), onSettled: () => { for (const k of [['mission', id], ['crew'], ['missions']]) void qc.invalidateQueries({ queryKey: k }); } });
  const act = run.mutate;

  if (error) return <div className="p-6"><ErrorNote error={error} fallback="Could not load this mission." /></div>;
  if (!m || !crew) return <div className="mx-auto max-w-6xl p-6"><div className="h-72 animate-pulse rounded-xl bg-surface-muted motion-reduce:animate-none" /></div>;

  const agent = (aid: string | null) => crew.agents.find((a) => a.id === aid);
  const opened = agent(open);
  const share = Math.min(100, Math.round((m.usage.tokens / m.maxTokens) * 100));
  const unsent = m.lineComments.filter((c) => !c.stepKey && !c.resolvedAt).length;
  const mayTake = !!m.branch && ['RUNNING', 'PAUSED', 'BLOCKED', 'AWAITING_REVIEW', 'PLAN_READY'].includes(m.status);
  const over = m.status === 'COMPLETED' || m.status === 'CANCELLED';
  const more = m.blockedReason?.includes('limit of') ? { maxTokens: m.maxTokens * 2, maxRuns: Math.min(60, m.maxRuns * 2), maxMinutes: Math.min(1_440, m.maxMinutes * 2) } : {};
  const decide = (d: 'accept' | 'changes' | 'discard') => act(async () => { const r = await decideMission(id, d, comment.trim() || undefined); setMessage(r.message); setComment(''); });

  return (
    <div className="mx-auto w-full max-w-6xl space-y-4 px-4 py-5">
      <Link to="/crew" className="inline-flex items-center gap-1 text-sm text-content-secondary hover:text-content"><ArrowLeft size={14} />Your team</Link>
      <header className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1"><h1 className="line-clamp-3 whitespace-pre-line text-xl font-semibold text-content">{m.goal}</h1><p className="mt-1 text-sm text-content-secondary">{m.project.name}</p></div>
        <MissionBadge status={m.status} />
        {canRun && !over && <div className="flex gap-2">
          {m.status === 'RUNNING' && <Button size="sm" variant="secondary" leadingIcon={<Pause size={13} />} onClick={() => act(() => missionAction(id, 'pause'))}>Pause</Button>}
          {m.status === 'PAUSED' && <Button size="sm" leadingIcon={<Play size={13} />} onClick={() => act(() => missionAction(id, 'resume'))}>Continue</Button>}
          {mayTake && <Button size="sm" variant="secondary" leadingIcon={<Hand size={13} />} loading={run.isPending} onClick={async () => { if (await confirm({ title: 'Take over this mission?', body: 'The agents stop and keep what they have done so far. You work on the same branch, here or in your own editor. When you hand it back, they carry on from your changes.', confirmLabel: 'Take over' })) act(() => takeOverMission(id)); }}>Take over</Button>}
          {m.status !== 'AWAITING_REVIEW' && <Button size="sm" variant="ghost" leadingIcon={<Square size={13} />} onClick={async () => { if (await confirm({ title: 'Stop this mission?', body: 'Every agent stops now. Work that was already merged stays on the mission branch, but the mission cannot be continued.', confirmLabel: 'Stop mission', tone: 'danger' })) act(() => missionAction(id, 'cancel')); }}>Stop</Button>}
        </div>}
      </header>
      <ErrorNote error={run.error} fallback="That did not work." />
      {(message || (m.status === 'COMPLETED' && m.resultUrl)) && <p role="status" className="rounded-lg bg-emerald-100 px-3 py-2 text-sm text-emerald-900 dark:bg-emerald-500/15 dark:text-emerald-200">{message ?? 'The work was accepted.'}{m.resultUrl && <> <a className="font-medium underline" href={m.resultUrl} target="_blank" rel="noreferrer">Open the pull request</a></>}</p>}

      {m.status !== 'TAKEN_OVER' && <MissionStage mission={m} agents={crew.agents} onOpen={setOpen} />}
      {canRun && <Asks mission={m} agents={crew.agents} act={act} />}

      {m.status === 'TAKEN_OVER' && m.takeover && <Takeover mission={m} canRun={canRun} />}
      {m.status === 'PLAN_READY' && canRun && <div className="flex flex-wrap items-center gap-3 rounded-xl border border-accent bg-accent-soft p-4"><p className="flex-1 text-sm text-content">The plan is below. Nothing has been changed yet.</p><Button loading={run.isPending} onClick={() => act(() => missionAction(id, 'accept-plan'))}>Start the work</Button></div>}
      {m.status === 'BLOCKED' && <div className="space-y-3 rounded-xl border border-amber-400/60 bg-amber-50 p-4 dark:bg-amber-500/10">
        <p className="break-words text-sm text-content"><span className="font-semibold">The team is stuck. </span>{m.blockedReason}</p>
        {canRun && <div className="flex flex-wrap items-center gap-2"><ModelPicker label="Model to try again with" none={m.model ? `Stay with ${m.model}` : "Each agent's own model"} className="!w-auto max-w-[260px]" value={model} onChange={setModel} /><Button size="sm" loading={run.isPending} onClick={() => act(() => missionAction(id, 'retry', { ...more, ...(model ? { model } : {}) }))}>{Object.keys(more).length ? 'Double the limits and continue' : 'Try again'}</Button>{m.branch && <Button size="sm" variant="secondary" onClick={() => act(() => missionAction(id, 'review-as-is'))}>Look at the work as it is</Button>}</div>}
        <ModelRuleNote value={model} taskId={m.taskId} agentIds={m.crew.map((c) => c.agentId)} />
      </div>}
      {m.status === 'AWAITING_REVIEW' && <div className="space-y-3 rounded-xl border border-line bg-surface p-4">
        <p className="text-base font-semibold text-content">Your decision</p><p className="text-sm text-content">{m.summary}</p>
        {canRun && <>
          <Textarea aria-label="What should change?" rows={2} value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Something to change? Say what, or click a line in the changes below." />
          <div className="flex flex-wrap gap-2">
            <Button variant="success" loading={run.isPending} onClick={() => decide('accept')}>{m.workspace?.kind === 'github' ? 'Accept and open a pull request' : m.workspace?.kind === 'existing' ? 'Accept and keep the branch' : 'Accept and merge'}</Button>
            <Button variant="secondary" disabled={!comment.trim() && !unsent} onClick={() => decide('changes')}>{unsent ? `Ask for changes (${unsent} on lines)` : 'Ask for changes'}</Button>
            <Button variant="ghost" onClick={async () => { if (await confirm({ title: 'Throw this work away?', body: 'The mission branch is removed and the project stays as it was.', confirmLabel: 'Throw away', tone: 'danger' })) decide('discard'); }}>Throw away</Button>
          </div></>}
      </div>}

      <div className="grid gap-4 lg:grid-cols-[1fr_1.25fr]">
        <div className="space-y-4">
          <Panel title="Steps"><ol className="divide-y divide-line">{m.steps.map((s) => <StepRow key={s.id} step={s} agent={agent(s.agentId)} />)}</ol></Panel>
          <Panel title="Conversation"><MissionChat mission={m} canWrite={canRun} /></Panel>
          <Panel title="Usage"><div className="space-y-2 px-4 py-3 text-sm text-content-secondary">
            <div role="progressbar" aria-label="Token budget used" aria-valuenow={share} aria-valuemin={0} aria-valuemax={100} className="h-1.5 overflow-hidden rounded-full bg-surface-muted"><div className="h-full bg-accent" style={{ width: `${share}%` }} /></div>
            <p>{m.usage.tokens.toLocaleString()} of {m.maxTokens.toLocaleString()} tokens · {m.usage.runs} of {m.maxRuns} runs</p>
            <p className="break-all">Model: {[...new Set(m.steps.flatMap((s) => s.runs.map((r) => r.model)).filter(Boolean))].join(', ') || 'not known yet'}</p>
            {m.workspace && <p className="break-all">Repository: {m.workspace.repoPath}</p>}
          </div></Panel>
        </div>
        <div className="space-y-4">
          {m.checks && <Panel title={m.checks.passed === null ? 'Tests: none in this project' : m.checks.passed ? 'Tests passed' : 'Tests failed'}><div className="px-4 py-3 text-sm">{m.checks.command && <p className="text-content-secondary">Lumey ran <code className="text-content">{m.checks.command}</code></p>}<pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-surface-muted p-2 text-xs text-content">{m.checks.output}</pre></div></Panel>}
          <Panel title={`Changes${m.files.length ? ` (${m.files.length})` : ''}`}><DiffView mission={m} canComment={canRun} /></Panel>
          <Panel title="Timeline"><ol className="space-y-2.5 px-4 py-3">{[...m.events].reverse().map((e) => { const a = agent(e.agentId); return (
            <li key={e.id} className="flex items-start gap-2.5 text-sm"><span className="mt-1.5 h-2 w-2 shrink-0 rounded-full" style={{ background: a?.color ?? '#8391a7' }} /><span className="min-w-0 flex-1 break-words text-content">{e.message}</span><time className="shrink-0 text-xs text-content-secondary" dateTime={e.at}>{new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time></li>); })}</ol></Panel>
        </div>
      </div>
      {opened && <AgentPanel agent={opened} canEdit={false} onEdit={() => undefined} onAssign={() => navigate('/crew')} onClose={() => setOpen(null)} />}
    </div>
  );
}

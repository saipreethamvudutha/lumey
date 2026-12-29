import { useQuery } from '@tanstack/react-query';
import { ArrowRight, TriangleAlert, UserRound } from 'lucide-react';
import { Link } from 'react-router-dom';
import { listModelChoices, listModelRules, type CardMove, type ModelRef, type MoveSource, type RunStatus } from '@/api/oversight';
import type { InboxItem } from '@/api/inbox';
import { ago } from '@/components/crew/parts';
import { Lumey } from '@/components/crew/Lumey';
import { Select } from '@/components/ui';
import { TASK_STATUS_LABELS } from '@/lib/constants';
import { cn } from '@/lib/cn';

export const compact = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
export const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString()} ${n === 1 ? one : many}`;
export function lasted(seconds: number | null): string {
  if (seconds === null) return '–';
  if (seconds < 60) return `${Math.round(seconds)} s`;
  return seconds < 3600 ? `${Math.round(seconds / 60)} min` : `${(seconds / 3600).toFixed(1)} h`;
}

const SOURCE: Record<MoveSource, string> = {
  BOARD: 'on the board', FORM: 'in the card', BULK: 'with other cards', REVIEW: 'in a review', DAILY_UPDATE: 'in a daily update', GITHUB: 'through GitHub',
  RUN: 'as its work went on', MISSION: 'with a mission', AGENT_TOOL: 'by its own choice',
};

export const RUN: Record<RunStatus, { label: string; tone: string }> = {
  QUEUED: { label: 'Waiting to start', tone: 'text-content-secondary' }, RUNNING: { label: 'Working', tone: 'text-accent' }, PAUSED: { label: 'Paused', tone: 'text-content-secondary' },
  AWAITING_INPUT: { label: 'Needs an answer', tone: 'text-amber-700 dark:text-amber-300' }, AWAITING_REVIEW: { label: 'Ready to review', tone: 'text-emerald-700 dark:text-emerald-300' },
  SUCCEEDED: { label: 'Finished', tone: 'text-emerald-700 dark:text-emerald-300' }, FAILED: { label: 'Failed', tone: 'text-rose-600 dark:text-rose-400' }, CANCELLED: { label: 'Stopped', tone: 'text-content-secondary' },
};
export const RunBadge = ({ status }: { status: RunStatus }) => <span className={cn('shrink-0 text-xs font-medium', RUN[status].tone)}>{RUN[status].label}</span>;

export function Section({ title, children, aside }: { title: string; children: React.ReactNode; aside?: React.ReactNode }) {
  return <section aria-label={title}><div className="mb-2 flex items-center justify-between gap-3"><h2 className="text-base font-semibold text-content">{title}</h2>{aside}</div>{children}</section>;
}
export const Nothing = ({ children }: { children: React.ReactNode }) => <p className="rounded-xl border border-dashed border-line px-4 py-6 text-center text-sm text-content-secondary">{children}</p>;

const status = (s: string | null) => (s ? TASK_STATUS_LABELS[s as keyof typeof TASK_STATUS_LABELS] ?? s : 'New');

/** Card moves: who, from where to where, when and why. */
export function MoveList({ moves, onCard = false }: { moves: CardMove[]; /** Already on the card, so do not name it. */ onCard?: boolean }) {
  return (
    <ul className="divide-y divide-line">
      {moves.map((m) => (
        <li key={m.id} className="flex items-start gap-3 py-2.5 text-sm">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-surface-muted text-content-secondary">
            {m.actor?.type === 'AGENT' ? <Lumey character={m.actor.character ?? 'byte'} color={m.actor.color ?? '#64748b'} name={m.actor.name} size={26} decorative /> : <UserRound size={14} />}
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-content">
              <span className="font-medium">{m.actor?.name ?? 'Someone'}</span>{' moved '}
              {onCard ? 'this' : <Link className="font-medium hover:text-accent" to={`/projects/${m.task.projectId}/tasks/${m.task.id}`}>{m.task.title}</Link>}{' '}
              <span className="inline-flex flex-wrap items-center gap-1 align-middle text-xs"><span className="rounded bg-surface-muted px-1.5 py-0.5">{status(m.fromStatus)}</span><ArrowRight size={12} aria-label="to" /><span className="rounded bg-accent-soft px-1.5 py-0.5 text-accent">{status(m.toStatus)}</span></span>
            </p>
            {m.reason && <p className="mt-0.5 break-words text-content-secondary">“{m.reason}”</p>}
            <p className="mt-0.5 text-xs text-content-secondary">
              <time dateTime={m.changedAt} title={new Date(m.changedAt).toLocaleString()}>{ago(m.changedAt)}</time>
              {m.source && ` · ${SOURCE[m.source]}`}{!onCard && ` · ${m.task.projectName}`}{m.overseer && ` · overseen by ${m.overseer.name}`}
              {m.missionId && <> · <Link className="text-accent hover:underline" to={`/missions/${m.missionId}`}>mission</Link></>}
            </p>
          </div>
        </li>
      ))}
    </ul>
  );
}

const WAITS = { clarification: 'asks', approval: 'wants your OK', review: 'is ready for review' } as const;
export function WaitingList({ items }: { items: InboxItem[] }) {
  return (
    <ul className="divide-y divide-line rounded-xl border border-amber-400/60 bg-surface">
      {items.map((i) => (
        <li key={`${i.kind}:${i.id}`} className="flex items-start gap-3 px-4 py-3 text-sm">
          <div className="min-w-0 flex-1">
            <p className="text-content"><span className="font-medium">{i.agent.name} {WAITS[i.kind]}</span> · {i.taskTitle}</p>
            <p className="mt-0.5 line-clamp-2 break-words text-content-secondary">{i.prompt}</p>
          </div>
          <span className="shrink-0 text-right text-xs text-content-secondary">{ago(i.waitingSince)}<br /><Link className="font-medium text-accent hover:underline" to={i.kind === 'review' ? `/projects/${i.projectId}/tasks/${i.taskId}` : '/agent-inbox'}>{i.kind === 'review' ? 'Look' : 'Answer'}</Link></span>
        </li>
      ))}
    </ul>
  );
}

const key = (m: ModelRef) => `${m.tier}|${m.name}`;
const TIER = { LOCAL: 'On this computer', SELF_HOSTED: 'Our own server', FRONTIER: 'Hosted, costs money' } as const;

/** Pick a model from those that are really there. A choice this person may not make is shown with the reason. */
export function ModelPicker({ value, onChange, none, id, className, label = 'Model' }: { value: { tier: ModelRef['tier'] | null; name: string } | null; onChange: (m: ModelRef | null) => void; none: string; id?: string; className?: string; label?: string }) {
  const { data } = useQuery({ queryKey: ['model-choices'], queryFn: listModelChoices, staleTime: 15_000 });
  // A choice saved without its tier is matched by name.
  const now = value && data?.find((m) => m.name === value.name && (!value.tier || m.tier === value.tier));
  return (
    <Select id={id} aria-label={label} className={className} value={now ? key(now) : value ? '?' : ''} onChange={(e) => { const m = data?.find((x) => key(x) === e.target.value); onChange(m ? { tier: m.tier, name: m.name } : null); }}>
      <option value="">{none}</option>
      {value && !now && <option value="?" disabled>{value.name}{data ? ' (no longer here)' : ''}</option>}
      {(Object.keys(TIER) as (keyof typeof TIER)[]).map((t) => {
        const here = data?.filter((m) => m.tier === t) ?? [];
        return here.length > 0 && <optgroup key={t} label={TIER[t]}>{here.map((m) => <option key={key(m)} value={key(m)} disabled={!!m.refused} title={m.refused ?? undefined}>{m.name}{m.connection ? ` · ${m.connection}` : ''}{m.isDefault ? ' (default)' : ''}{m.refused ? ` – ${m.hosted ? 'super admin only' : 'too big here'}` : ''}</option>)}</optgroup>;
      })}
    </Select>
  );
}

/** Says so when a gateway rule will overrule the model someone picked. */
export function ModelRuleNote({ value, projectId, taskId, agentIds }: { value: { tier: ModelRef['tier'] | null; name: string } | null; projectId?: string; taskId?: string; agentIds?: string[] }) {
  const on = { projectId, taskId, agentIds };
  const { data } = useQuery({ queryKey: ['model-rules', on], queryFn: () => listModelRules(on), staleTime: 15_000, enabled: !!value });
  const over = value ? (data ?? []).filter((r) => r.model !== value.name || (value.tier !== null && r.tier !== value.tier)) : [];
  if (!value || !over.length) return null;
  return (
    <div role="status" className="mt-2 flex items-start gap-2 rounded-lg border border-amber-400/60 bg-amber-50 px-3 py-2 text-xs text-content dark:bg-amber-500/10">
      <TriangleAlert size={14} className="mt-0.5 shrink-0 text-amber-700 dark:text-amber-300" />
      <div className="min-w-0 space-y-1 break-words">
        {over.map((r) => <p key={r.name}>The gateway rule “{r.name}” sends {r.onlyFor ?? 'this work'} to <span className="font-medium">{r.model ?? 'another model'}</span>, not {value.name}.</p>)}
        <p className="text-content-secondary">Rules come first, so that limits on cost and data hold. An admin can change them on the Gateway page.</p>
      </div>
    </div>
  );
}

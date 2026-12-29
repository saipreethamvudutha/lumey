import { useQuery } from '@tanstack/react-query';
import { TriangleAlert } from 'lucide-react';
import { getCrew, type Agent, type MissionStatus } from '@/api/crew';
import { extractApiErrorMessage } from '@/lib/apiErrorMessage';
import { cn } from '@/lib/cn';
import { useUIStore, type AgentDisplay } from '@/stores/uiStore';
import { Lumey, STATE_COLOR, STATE_LABEL } from './Lumey';

const BUSY = new Set(['thinking', 'working', 'reviewing', 'collaborating', 'waiting', 'blocked']);

/** The crew, asked for often while someone works and rarely while nobody does. */
export function useCrew() {
  return useQuery({
    queryKey: ['crew'], queryFn: getCrew,
    refetchInterval: (q) => (q.state.data?.agents.some((a) => BUSY.has(a.activity.state)) ? 1_500 : 5_000),
  });
}

export const MISSION: Record<MissionStatus, { label: string; tone: string; live: boolean }> = {
  PLANNING: { label: 'Planning', tone: 'bg-accent-soft text-accent', live: true },
  PLAN_READY: { label: 'Plan needs your OK', tone: 'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300', live: false },
  RUNNING: { label: 'In progress', tone: 'bg-accent-soft text-accent', live: true },
  PAUSED: { label: 'Paused', tone: 'bg-surface-muted text-content-secondary', live: false },
  BLOCKED: { label: 'Needs your help', tone: 'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300', live: false },
  AWAITING_REVIEW: { label: 'Ready for your review', tone: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300', live: false },
  TAKEN_OVER: { label: 'Taken over', tone: 'bg-violet-100 text-violet-800 dark:bg-violet-500/15 dark:text-violet-300', live: false },
  COMPLETED: { label: 'Accepted', tone: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300', live: false },
  CANCELLED: { label: 'Stopped', tone: 'bg-surface-muted text-content-secondary', live: false },
};

export function MissionBadge({ status }: { status: MissionStatus }) {
  const m = MISSION[status];
  return <span className={cn('inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium', m.tone)}>{m.live && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current motion-reduce:animate-none" />}{m.label}</span>;
}

export function StateBadge({ agent }: { agent: Agent }) {
  const s = agent.activity.state;
  return <span className="inline-flex items-center gap-1.5 text-xs font-medium text-content-secondary"><span className="h-2 w-2 rounded-full" style={{ background: STATE_COLOR[s] }} />{agent.enabled ? STATE_LABEL[s] : 'Switched off'}</span>;
}

/** An agent on the floor: the character, its name and, while it is busy, what it is doing. */
export function AgentFigure({ agent, onOpen, size = 104, room = true }: { agent: Agent; onOpen: () => void; size?: number; /** Keep space for speech, so nothing jumps when someone starts talking. */ room?: boolean }) {
  const { state, headline, detail } = agent.activity;
  const talking = state !== 'idle' && state !== 'sleeping';
  return (
    <button type="button" onClick={onOpen} className="group relative flex w-[150px] flex-col items-center rounded-xl px-1 pb-2 pt-1 text-center transition-colors hover:bg-surface-muted" aria-label={`${agent.name}, ${agent.title}. ${headline}`}>
      <span className={cn('flex w-full items-end justify-center', room && 'h-[44px]')}>
        {talking && (
          <span className="line-clamp-2 rounded-lg border border-line bg-surface-raised px-2 py-1 text-xs leading-tight text-content shadow-soft" title={detail ?? headline}>{headline}</span>
        )}
      </span>
      <Lumey character={agent.character} color={agent.color} name={agent.name} state={state} size={size} decorative />
      <span className="mt-1 text-sm font-semibold text-content">{agent.name}</span>
      <span className="line-clamp-1 text-xs text-content-secondary">{agent.title}</span>
      <StateBadge agent={agent} />
    </button>
  );
}

const DISPLAY: { value: AgentDisplay; label: string }[] = [{ value: 'animated', label: 'Animated' }, { value: 'still', label: 'Still' }, { value: 'minimal', label: 'Minimal' }];

export function DisplaySwitch() {
  const { agentDisplay, setAgentDisplay } = useUIStore();
  return (
    <div role="radiogroup" aria-label="How agents are shown" className="inline-flex rounded-lg border border-line bg-surface p-0.5">
      {DISPLAY.map((d) => (
        <button key={d.value} type="button" role="radio" aria-checked={agentDisplay === d.value} onClick={() => setAgentDisplay(d.value)}
          className={cn('rounded-md px-2.5 py-1 text-xs font-medium', agentDisplay === d.value ? 'bg-accent-soft text-accent' : 'text-content-secondary hover:text-content')}>{d.label}</button>
      ))}
    </div>
  );
}

export function ErrorNote({ error, fallback }: { error: unknown; fallback: string }) {
  if (!error) return null;
  return <p role="alert" className="flex items-start gap-1.5 text-sm text-rose-600 dark:text-rose-400"><TriangleAlert size={15} className="mt-0.5 shrink-0" />{extractApiErrorMessage(error, fallback)}</p>;
}

export function ago(iso: string | null): string {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}

export const TOOL_LABEL: Record<string, string> = {
  read_file: 'Read files', list_dir: 'List folders', grep: 'Search code', ask_human: 'Ask you questions', write_file: 'Write files', edit_file: 'Edit files',
  bash: 'Run commands', run_tests: 'Run tests', git_commit: 'Commit', open_pr: 'Open pull requests', create_task: 'Create tasks', delegate: 'Use sub-agents', move_card: 'Move its card',
};

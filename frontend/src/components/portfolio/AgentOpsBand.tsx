import { Link } from 'react-router-dom';
import { Radio, Layers, CheckCircle2, ShieldQuestion, MessageCircleQuestion, ShieldCheck, ArrowRight } from 'lucide-react';
import { useFleetOverview } from '@/hooks/useFleet';
import { useInbox } from '@/hooks/useInbox';
import { formatRelative } from '@/lib/formatters';
import { cn } from '@/lib/cn';

/**
 * AI operations cockpit band — the agentic pulse of the studio, at the top of
 * the portfolio home. Left: four live tiles (active / queued / shipped-24h /
 * waiting-on-you). Right: the human-in-the-loop queue — the runs parked on the
 * current user's decision, with a one-click path into the agent inbox.
 *
 * Reuses the same self-refreshing hooks as the Fleet page (10s) and the agent
 * inbox (15s), so this stays live without the home orchestrating extra fetches.
 */
export function AgentOpsBand() {
  const { data: fleet, isLoading } = useFleetOverview();
  const { data: inbox } = useInbox();

  const active = fleet?.totals.active ?? 0;
  const queued = fleet?.byStatus.find((s) => s.status === 'QUEUED')?.count ?? 0;
  const shipped = fleet?.last24h.runs ?? 0;
  const waiting = inbox ?? [];

  return (
    <div className="grid gap-3 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1.6fr)]">
      {/* ── Live tiles ── */}
      <div className="grid grid-cols-2 gap-2">
        <Tile accent pulse={active > 0} icon={<Radio size={13} />} label="Active runs" value={active} loading={isLoading} to="/fleet" />
        <Tile icon={<Layers size={13} />} label="Queued" value={queued} loading={isLoading} to="/fleet" />
        <Tile icon={<CheckCircle2 size={13} />} label="Shipped · 24h" value={shipped} loading={isLoading} to="/fleet" />
        <Tile attn={waiting.length > 0} icon={<ShieldQuestion size={13} />} label="Waiting on you" value={waiting.length} to="/agent-inbox" />
      </div>

      {/* ── Human-in-the-loop queue ── */}
      <div className="rounded-xl border border-line bg-surface p-3.5">
        <div className="mb-2.5 flex items-center justify-between">
          <h3 className="flex items-center gap-1.5 text-[12px] font-semibold text-content">
            <ShieldCheck size={13} className="text-accent" />
            Human-in-the-loop
          </h3>
          <Link to="/agent-inbox" className="inline-flex items-center gap-0.5 text-[11px] font-medium text-accent hover:underline">
            Open inbox <ArrowRight size={11} />
          </Link>
        </div>

        {waiting.length === 0 ? (
          <div className="flex items-center gap-2 rounded-lg bg-surface-muted px-3 py-4 text-[12px] text-content-muted">
            <CheckCircle2 size={15} className="text-emerald-500" />
            No runs are waiting — every agent has what it needs.
          </div>
        ) : (
          <ul className="space-y-1">
            {waiting.slice(0, 3).map((item) => (
              <li key={item.id}>
                <Link
                  to="/agent-inbox"
                  className="group flex items-center gap-2.5 rounded-lg px-2 py-1.5 transition-colors hover:bg-surface-muted"
                >
                  <span className={cn(
                    'flex h-6 w-6 shrink-0 items-center justify-center rounded-md',
                    item.kind === 'approval'
                      ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400'
                      : 'bg-accent-soft text-accent',
                  )}>
                    {item.kind === 'approval' ? <ShieldCheck size={13} /> : <MessageCircleQuestion size={13} />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[12.5px] font-medium text-content">{item.taskTitle}</span>
                    <span className="block truncate text-[11px] text-content-muted">
                      {item.kind === 'approval' ? 'Approval' : 'Question'} · {item.projectName} · waiting {formatRelative(item.waitingSince)}
                    </span>
                  </span>
                  <ArrowRight size={12} className="shrink-0 text-content-muted opacity-0 transition group-hover:opacity-100" />
                </Link>
              </li>
            ))}
            {waiting.length > 3 && (
              <li className="px-2 pt-1 text-[11px] text-content-muted">
                +{waiting.length - 3} more waiting in the inbox
              </li>
            )}
          </ul>
        )}
      </div>
    </div>
  );
}

function Tile({
  icon, label, value, accent, attn, pulse, loading, to,
}: {
  icon: React.ReactNode;
  label: string;
  value: number;
  accent?: boolean;
  attn?: boolean;
  pulse?: boolean;
  loading?: boolean;
  to: string;
}) {
  return (
    <Link
      to={to}
      className={cn(
        'group relative flex flex-col justify-between rounded-xl border p-3 transition-colors',
        accent ? 'border-accent/30 bg-accent-soft hover:border-accent/50'
          : attn ? 'border-amber-400/40 bg-amber-50/50 dark:bg-amber-500/[0.06] hover:border-amber-400/60'
          : 'border-line bg-surface hover:border-line-strong',
      )}
    >
      <span className={cn(
        'flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-[0.06em]',
        accent ? 'text-accent' : attn ? 'text-amber-600 dark:text-amber-400' : 'text-content-muted',
      )}>
        {icon}
        {label}
        {pulse && <span className="ml-0.5 h-1.5 w-1.5 animate-pulse rounded-full bg-accent" />}
      </span>
      <span className="mt-2 text-2xl font-semibold tabular-nums text-content">
        {loading ? '—' : value.toLocaleString()}
      </span>
    </Link>
  );
}

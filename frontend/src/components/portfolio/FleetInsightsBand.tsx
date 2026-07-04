import { Link } from 'react-router-dom';
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
  PieChart, Pie, Cell,
} from 'recharts';
import { ArrowRight, Cpu, Activity as ActivityIcon, ListChecks } from 'lucide-react';
import { useFleetActivity, useFleetOverview, useFleetRuns } from '@/hooks/useFleet';
import type { RunStatus } from '@/api/agentRuns';
import { formatRelative } from '@/lib/formatters';
import { cn } from '@/lib/cn';

/**
 * Fleet analytics band — the three data widgets from the reference dashboard:
 *   1. Fleet activity — a 14-day line chart of runs / completions / failures.
 *   2. Model routing — a donut of which models the fleet ran on.
 *   3. Recent runs — the latest runs across the visible fleet.
 * All three read the same self-refreshing fleet hooks as the Fleet console, so
 * the home stays live without bespoke fetching.
 */
export function FleetInsightsBand() {
  return (
    <div className="space-y-3">
      <div className="grid gap-3 lg:grid-cols-[1.7fr_1fr]">
        <ActivityChart />
        <ModelDonut />
      </div>
      <RecentRuns />
    </div>
  );
}

// ─── Shared card shell ───────────────────────────────────────────────────────
function Card({ title, icon, action, children, className }: {
  title: string; icon: React.ReactNode; action?: React.ReactNode; children: React.ReactNode; className?: string;
}) {
  return (
    <div className={cn('rounded-xl border border-line bg-surface p-4', className)}>
      <div className="mb-3 flex items-center justify-between">
        <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-content">
          <span className="text-accent">{icon}</span>
          {title}
        </h3>
        {action}
      </div>
      {children}
    </div>
  );
}

// ─── 1. Fleet activity line chart ────────────────────────────────────────────
const AXIS = '#94a3b8';
const SERIES = [
  { key: 'runs', label: 'Runs', color: '#3b82f6' },
  { key: 'completed', label: 'Completed', color: '#10b981' },
  { key: 'failed', label: 'Failed', color: '#f43f5e' },
] as const;

function ActivityChart() {
  const { data, isLoading } = useFleetActivity(14);
  const rows = (data ?? []).map((d) => ({ ...d, label: shortDay(d.date) }));
  const hasAny = rows.some((r) => r.runs || r.completed || r.failed);

  return (
    <Card
      title="Fleet activity"
      icon={<ActivityIcon size={14} />}
      action={
        <Link to="/fleet" className="inline-flex items-center gap-0.5 text-[11px] font-medium text-accent hover:underline">
          View all runs <ArrowRight size={11} />
        </Link>
      }
    >
      <div className="mb-2 flex items-center gap-4">
        {SERIES.map((s) => (
          <span key={s.key} className="inline-flex items-center gap-1.5 text-[11px] text-content-secondary">
            <span className="h-2 w-2 rounded-full" style={{ backgroundColor: s.color }} />
            {s.label}
          </span>
        ))}
      </div>
      {isLoading ? (
        <div className="h-[180px] animate-pulse rounded-lg bg-surface-muted" />
      ) : !hasAny ? (
        <div className="flex h-[180px] items-center justify-center text-[12px] text-content-muted">
          No agent runs in the last 14 days.
        </div>
      ) : (
        <ResponsiveContainer width="100%" height={180}>
          <LineChart data={rows} margin={{ top: 5, right: 8, left: -18, bottom: 0 }}>
            <CartesianGrid strokeDasharray="0" stroke="rgba(148,163,184,0.12)" vertical={false} />
            <XAxis dataKey="label" tick={{ fontSize: 10, fill: AXIS }} axisLine={{ stroke: 'rgba(148,163,184,0.2)' }} tickLine={false} interval="preserveStartEnd" minTickGap={24} />
            <YAxis tick={{ fontSize: 10, fill: AXIS }} axisLine={false} tickLine={false} allowDecimals={false} width={34} />
            <Tooltip
              contentStyle={{ fontSize: 12, borderRadius: 10, border: 'none', backgroundColor: 'rgba(15,23,42,0.95)', color: '#e2e8f0', boxShadow: '0 8px 30px rgba(0,0,0,0.3)' }}
              labelStyle={{ fontWeight: 600, color: '#f1f5f9', marginBottom: 4 }}
              cursor={{ stroke: 'rgba(148,163,184,0.3)' }}
            />
            {SERIES.map((s) => (
              <Line key={s.key} type="monotone" dataKey={s.key} name={s.label} stroke={s.color} strokeWidth={2} dot={false} activeDot={{ r: 3 }} />
            ))}
          </LineChart>
        </ResponsiveContainer>
      )}
    </Card>
  );
}

// ─── 2. Model routing donut ──────────────────────────────────────────────────
const MODEL_COLORS = ['#2563eb', '#10b981', '#3b82f6', '#f59e0b', '#8b5cf6', '#94a3b8'];

function ModelDonut() {
  const { data, isLoading } = useFleetOverview();
  const byModel = data?.byModel ?? [];
  const total = byModel.reduce((n, m) => n + m.runs, 0);

  // Top 5 models + a rolled-up "Other" slice.
  const top = byModel.slice(0, 5);
  const otherRuns = byModel.slice(5).reduce((n, m) => n + m.runs, 0);
  const slices = [
    ...top.map((m, i) => ({ name: m.model, runs: m.runs, color: MODEL_COLORS[i] })),
    ...(otherRuns > 0 ? [{ name: 'Other', runs: otherRuns, color: MODEL_COLORS[5] }] : []),
  ];

  return (
    <Card
      title="Model routing"
      icon={<Cpu size={14} />}
      action={
        <Link to="/models" className="inline-flex items-center gap-0.5 text-[11px] font-medium text-accent hover:underline">
          Routes <ArrowRight size={11} />
        </Link>
      }
    >
      {isLoading ? (
        <div className="h-[180px] animate-pulse rounded-lg bg-surface-muted" />
      ) : total === 0 ? (
        <div className="flex h-[180px] items-center justify-center text-[12px] text-content-muted">No runs yet.</div>
      ) : (
        <div className="flex items-center gap-4">
          <div className="relative h-[132px] w-[132px] shrink-0">
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie data={slices} cx="50%" cy="50%" innerRadius={42} outerRadius={62} paddingAngle={2} dataKey="runs" stroke="none">
                  {slices.map((s) => <Cell key={s.name} fill={s.color} />)}
                </Pie>
                <Tooltip
                  formatter={(value: number, name: string) => [`${value} runs · ${Math.round((value / total) * 100)}%`, name]}
                  contentStyle={{ fontSize: 12, borderRadius: 10, border: 'none', backgroundColor: 'rgba(15,23,42,0.95)', color: '#e2e8f0' }}
                />
              </PieChart>
            </ResponsiveContainer>
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
              <span className="text-xl font-semibold tabular-nums text-content">{total.toLocaleString()}</span>
              <span className="text-[10px] text-content-muted">runs</span>
            </div>
          </div>
          <ul className="min-w-0 flex-1 space-y-1.5">
            {slices.map((s) => (
              <li key={s.name} className="flex items-center gap-2 text-[11px]">
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: s.color }} />
                <span className="min-w-0 flex-1 truncate font-mono text-content-secondary" title={s.name}>{s.name}</span>
                <span className="shrink-0 tabular-nums text-content-muted">{Math.round((s.runs / total) * 100)}%</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}

// ─── 3. Recent runs list ─────────────────────────────────────────────────────
const RUN_DOT: Record<RunStatus, string> = {
  QUEUED: 'bg-gray-400', RUNNING: 'bg-accent', PAUSED: 'bg-indigo-400',
  AWAITING_INPUT: 'bg-amber-500', AWAITING_REVIEW: 'bg-amber-500', BLOCKED: 'bg-rose-500',
  SUCCEEDED: 'bg-emerald-500', FAILED: 'bg-rose-500', CANCELLED: 'bg-gray-400',
};

function RecentRuns() {
  const { data, isLoading } = useFleetRuns();
  const runs = (data ?? []).slice(0, 6);

  return (
    <Card
      title="Recent runs"
      icon={<ListChecks size={14} />}
      action={
        <Link to="/fleet" className="inline-flex items-center gap-0.5 text-[11px] font-medium text-accent hover:underline">
          Open Fleet <ArrowRight size={11} />
        </Link>
      }
    >
      {isLoading ? (
        <div className="h-24 animate-pulse rounded-lg bg-surface-muted" />
      ) : runs.length === 0 ? (
        <div className="py-6 text-center text-[12px] text-content-muted">No runs yet.</div>
      ) : (
        <ul className="divide-y divide-line">
          {runs.map((r) => (
            <li key={r.id}>
              <Link
                to={`/projects/${r.task.projectId}/tasks/${r.task.id}`}
                className="group flex items-center gap-2.5 py-2 transition-colors hover:bg-surface-muted -mx-1 px-1 rounded"
              >
                <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', RUN_DOT[r.status])} />
                <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-content">{r.task.title}</span>
                <span className="hidden shrink-0 font-mono text-[10.5px] text-content-muted sm:inline">{r.model ?? '—'}</span>
                <span className="shrink-0 text-[11px] text-content-secondary">{r.agent.name}</span>
                <span className="w-16 shrink-0 text-right text-[10.5px] text-content-muted">{formatRelative(r.createdAt)}</span>
                <ArrowRight size={12} className="shrink-0 text-content-muted opacity-0 transition group-hover:opacity-100" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

// ─── helpers ─────────────────────────────────────────────────────────────────
function shortDay(iso: string): string {
  // "2026-07-04" → "Jul 4" without constructing a tz-shifted Date.
  const [, m, d] = iso.split('-');
  const months = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${months[Number(m)]} ${Number(d)}`;
}

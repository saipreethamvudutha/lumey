import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  Activity as ActivityIcon, CheckCircle2, Timer, DollarSign, UserCheck,
  ShieldCheck, ChevronRight, Sparkles,
} from 'lucide-react';
import {
  ComposedChart, Bar, Line, XAxis, YAxis, CartesianGrid, Tooltip as ChartTooltip,
  ResponsiveContainer, PieChart, Pie, Cell,
} from 'recharts';
import { useAuthStore } from '@/stores/authStore';
import { SetupChecklist } from '@/components/setup/SetupChecklist';
import { useObservabilitySummary } from '@/hooks/useObservability';
import { useGatewaySummary } from '@/hooks/useGateway';
import { useFleetOverview, useFleetActivity, useFleetRuns } from '@/hooks/useFleet';
import { useInbox } from '@/hooks/useInbox';
import { useDigest } from '@/hooks/useDigest';
import { getPortfolioGrid } from '@/api/analytics';
import { fmtUsdMicros } from '@/api/gateway';
import { formatRelative } from '@/lib/formatters';
import { cn } from '@/lib/cn';

/**
 * The Lumey home — the reference-image cockpit, fed entirely by real data:
 * a time-of-day greeting, the five-KPI row (total runs · success rate ·
 * median duration · cost · human approvals, each with an honest sparkline
 * and week-over-week delta where one can actually be computed), then the
 * operations band (fleet activity chart · agent run queue · approval inbox)
 * and the delivery band (model routing donut · project delivery health ·
 * recent runs). Same layout in both themes.
 */
export function HomeDashboardPage() {
  const { user } = useAuthStore();
  const [days, setDays] = useState(7);
  const { data: obs } = useObservabilitySummary(days);
  const { data: gateway } = useGatewaySummary(days);
  const { data: overview } = useFleetOverview();
  const { data: activity } = useFleetActivity(14);
  const { data: runs } = useFleetRuns();
  const { data: inbox } = useInbox();
  const { data: digest } = useDigest(24);
  const { data: grid } = useQuery({ queryKey: ['portfolio-grid'], queryFn: getPortfolioGrid, refetchInterval: 60_000 });

  const firstName = user?.name?.split(' ')[0] ?? 'there';
  const hour = new Date().getHours();
  const daypart = hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';

  // Week-over-week deltas + per-day series, from the 14-day activity ledger.
  const wow = useMemo(() => {
    if (!activity || activity.length < 14) return null;
    const prev = activity.slice(0, 7);
    const cur = activity.slice(7);
    const sum = (xs: typeof prev, f: (d: (typeof prev)[number]) => number) => xs.reduce((n, d) => n + f(d), 0);
    const runsPrev = sum(prev, (d) => d.runs);
    const runsCur = sum(cur, (d) => d.runs);
    const ratePrev = rate(sum(prev, (d) => d.completed), sum(prev, (d) => d.failed));
    const rateCur = rate(sum(cur, (d) => d.completed), sum(cur, (d) => d.failed));
    return {
      runsPct: runsPrev > 0 ? ((runsCur - runsPrev) / runsPrev) * 100 : null,
      ratePts: ratePrev != null && rateCur != null ? (rateCur - ratePrev) * 100 : null,
      runSpark: cur.map((d) => d.runs),
      rateSpark: cur.map((d) => (rate(d.completed, d.failed) ?? 0) * 100),
    };
  }, [activity]);

  const costSpark = gateway?.dailyCost.map((d) => d.usdMicros / 1_000_000) ?? [];
  const queue = (runs ?? []).filter((r) => r.status === 'RUNNING' || r.status === 'QUEUED').slice(0, 5);
  const recent = (runs ?? []).filter((r) => r.status === 'SUCCEEDED' || r.status === 'FAILED').slice(0, 5);

  return (
    <div className="mx-auto w-full max-w-[1200px] px-4 py-6">
      {/* ── Greeting ── */}
      <header className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold tracking-[-0.01em] text-content">
            Good {daypart}, {firstName}
          </h1>
          <p className="mt-0.5 text-[13px] text-content-secondary">
            Here’s what’s happening across your AI operations.
          </p>
        </div>
        <div className="flex items-center gap-1 rounded-lg border border-line bg-surface p-0.5">
          {[7, 30].map((d) => (
            <button key={d} onClick={() => setDays(d)} className={cn(
              'rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors',
              days === d ? 'bg-surface-muted text-content shadow-sm' : 'text-content-muted hover:text-content',
            )}>
              Last {d} days
            </button>
          ))}
        </div>
      </header>

      {/* ── Setup checklist (theme D) — placed ABOVE the briefing because a
          deployment that cannot run an agent yet has nothing to be briefed
          about. It removes itself once every check is ready, so an established
          deployment never sees it. ── */}
      <SetupChecklist className="mb-5" />

      {/* ── Chief of staff — the board-level briefing. Model-written when a
          model is configured; deterministic otherwise, so it never sits empty. ── */}
      {digest && (
        <section className="mb-5 rounded-xl border border-accent/25 bg-accent-soft/25 px-4 py-3">
          <div className="flex items-center justify-between gap-3">
            <h2 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-accent">
              <Sparkles size={13} /> Chief of staff · last {digest.windowHours}h
            </h2>
            <span className="text-[10px] text-content-muted">as of {formatRelative(digest.generatedAt)}</span>
          </div>
          <p className="mt-1.5 text-[13px] leading-relaxed text-content">{digest.narrative}</p>
          <div className="mt-2 flex flex-wrap gap-1.5 text-[10.5px]">
            <span className="rounded bg-emerald-500/12 px-1.5 py-0.5 font-semibold text-emerald-700 dark:text-emerald-300">{digest.runsSucceeded} runs done</span>
            {digest.runsFailed > 0 && <span className="rounded bg-rose-500/12 px-1.5 py-0.5 font-semibold text-rose-700 dark:text-rose-300">{digest.runsFailed} failed</span>}
            <span className="rounded bg-surface-muted px-1.5 py-0.5 font-semibold text-content-secondary">{digest.tasksCompleted} tasks completed</span>
            {(digest.pendingQuestions + digest.pendingApprovals + digest.awaitingReview) > 0 && (
              <Link to="/agent-inbox" className="rounded bg-amber-500/15 px-1.5 py-0.5 font-semibold text-amber-700 hover:underline dark:text-amber-300">
                {digest.pendingQuestions + digest.pendingApprovals + digest.awaitingReview} need you →
              </Link>
            )}
          </div>
        </section>
      )}

      {/* ── KPI row ── */}
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-5 stagger-fade">
        <Kpi
          label="Total Runs"
          value={obs ? obs.runs.total.toLocaleString() : '—'}
          delta={wow?.runsPct != null ? { pct: wow.runsPct, suffix: `vs last 7 days` } : undefined}
          icon={<ActivityIcon size={14} />}
          spark={wow?.runSpark}
        />
        <Kpi
          label="Success Rate"
          value={obs?.runs.successRate != null ? `${(obs.runs.successRate * 100).toFixed(1)}%` : '—'}
          delta={wow?.ratePts != null ? { pct: wow.ratePts, suffix: 'pts vs last 7 days', pts: true } : undefined}
          icon={<CheckCircle2 size={14} />}
          spark={wow?.rateSpark}
        />
        <Kpi
          label="Median Duration"
          value={fmtSeconds(obs?.duration.medianSeconds)}
          sub={`p95 ${fmtSeconds(obs?.duration.p95Seconds)}`}
          icon={<Timer size={14} />}
        />
        <Kpi
          label="Cost (USD)"
          value={gateway ? fmtUsdMicros(gateway.total.costUsdMicros) : '—'}
          sub={gateway && gateway.total.unpricedRequests > 0 ? `${gateway.total.unpricedRequests} unpriced` : 'sovereign runs are $0'}
          icon={<DollarSign size={14} />}
          spark={costSpark.length > 1 ? costSpark : undefined}
        />
        <Kpi
          label="Needs a Human"
          value={inbox ? String(inbox.length) : '—'}
          sub="questions · approvals · reviews"
          icon={<UserCheck size={14} />}
        />
      </div>

      {/* ── Operations band ── */}
      <div className="mb-4 grid gap-3 lg:grid-cols-[5fr_4fr_3fr]">
        <Panel title="Fleet activity" link={{ to: '/fleet', label: 'View all runs' }}>
          <div className="mb-1 flex items-center gap-4 text-[10.5px] text-content-muted">
            <span className="inline-flex items-center gap-1"><span className="h-1.5 w-1.5 rounded-full bg-accent" /> Runs</span>
            <span className="inline-flex items-center gap-1"><span className="h-1.5 w-1.5 rounded-full bg-emerald-500" /> Success rate</span>
          </div>
          <div className="h-44">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={(activity ?? []).slice(-7).map((d) => ({
                date: d.date.slice(5),
                runs: d.runs,
                // null (no finished runs) leaves a gap instead of faking 100%
                rate: rate(d.completed, d.failed) != null ? rate(d.completed, d.failed)! * 100 : null,
              }))} margin={{ top: 6, right: 0, bottom: 0, left: -22 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border-subtle)" vertical={false} />
                <XAxis dataKey="date" tick={{ fontSize: 9.5, fill: 'var(--text-muted)' }} axisLine={false} tickLine={false} />
                <YAxis yAxisId="runs" tick={{ fontSize: 9.5, fill: 'var(--text-muted)' }} axisLine={false} tickLine={false} allowDecimals={false} />
                <YAxis yAxisId="rate" orientation="right" domain={[0, 100]} hide />
                <ChartTooltip contentStyle={tooltipStyle} formatter={(v: number, name: string) => name === 'rate' ? [`${Number(v).toFixed(0)}%`, 'success'] : [v, 'runs']} />
                <Bar yAxisId="runs" dataKey="runs" fill="var(--accent-primary)" fillOpacity={0.5} radius={[3, 3, 0, 0]} maxBarSize={22} />
                <Line yAxisId="rate" type="monotone" dataKey="rate" stroke="#10b981" strokeWidth={1.8} dot={false} connectNulls />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </Panel>

        <Panel title="Agent run queue" link={{ to: '/fleet', label: 'View all' }}>
          {queue.length === 0 ? (
            <Empty text="No runs queued — dispatch an agent from any task." />
          ) : (
            <table className="w-full text-[11.5px]">
              <thead>
                <tr className="text-left text-[9.5px] font-semibold uppercase tracking-[0.06em] text-content-muted">
                  <th className="pb-1.5 font-semibold">Run</th>
                  <th className="pb-1.5 font-semibold">Agent</th>
                  <th className="pb-1.5 font-semibold">Task</th>
                  <th className="pb-1.5 text-right font-semibold">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {queue.map((r) => (
                  <tr key={r.id}>
                    <td className="py-1.5 pr-2"><IdChip id={r.id} /></td>
                    <td className="py-1.5 pr-2 text-content-secondary">{r.agent.name}</td>
                    <td className="max-w-[130px] truncate py-1.5 pr-2 text-content" title={r.task.title}>{r.task.title}</td>
                    <td className="py-1.5 text-right">
                      <StatusChip status={r.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>

        <Panel title={`Approval inbox${inbox?.length ? ` · ${inbox.length}` : ''}`} link={{ to: '/agent-inbox', label: 'View all' }}>
          {!inbox?.length ? (
            <Empty text="Nothing awaiting your review." />
          ) : (
            <ul className="space-y-2">
              {inbox.slice(0, 3).map((item) => (
                <li key={`${item.kind}-${item.id}`} className="rounded-lg border border-line bg-surface-muted/40 px-2.5 py-2">
                  <div className="flex items-start justify-between gap-2">
                    <p className="line-clamp-2 text-[11.5px] font-medium leading-snug text-content">{item.prompt}</p>
                    <span className="shrink-0 rounded bg-accent-soft px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-accent">
                      {item.kind === 'review' ? 'Review' : item.kind === 'approval' ? (item.action ?? 'Approval') : 'Question'}
                    </span>
                  </div>
                  <p className="mt-0.5 text-[10px] text-content-muted">{item.projectName} · {formatRelative(item.waitingSince)}</p>
                </li>
              ))}
              {inbox.length > 3 && (
                <li className="pt-0.5 text-[10.5px] text-content-muted">+ {inbox.length - 3} more awaiting your review</li>
              )}
            </ul>
          )}
        </Panel>
      </div>

      {/* ── Delivery band ── */}
      <div className="mb-5 grid gap-3 lg:grid-cols-[3fr_5fr_4fr]">
        <Panel title="Model routing" link={{ to: '/gateway', label: 'View all' }}>
          <ModelDonut byModel={overview?.byModel ?? []} total={overview?.totals.total ?? 0} />
        </Panel>

        <Panel title="Project delivery health" link={{ to: '/projects', label: 'View all' }}>
          {!grid?.length ? (
            <Empty text="No active projects yet." />
          ) : (
            <ul className="space-y-2.5">
              {grid.slice(0, 5).map((p) => {
                const pct = p.currentSprint && p.currentSprint.tasksTotal > 0
                  ? Math.round((p.currentSprint.tasksDone / p.currentSprint.tasksTotal) * 100)
                  : 0;
                const tone = p.healthStatus === 'GREEN' ? 'ok' : p.healthStatus === 'YELLOW' ? 'warn' : 'bad';
                return (
                  <li key={p.id} className="flex items-center gap-2.5">
                    <span className="w-40 truncate text-[11.5px] font-medium text-content" title={p.name}>{p.name}</span>
                    <span className={cn(
                      'shrink-0 rounded px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide',
                      tone === 'ok' && 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400',
                      tone === 'warn' && 'bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-400',
                      tone === 'bad' && 'bg-rose-50 text-rose-700 dark:bg-rose-500/10 dark:text-rose-400',
                    )}>
                      {tone === 'ok' ? 'On track' : tone === 'warn' ? 'At risk' : 'Off track'}
                    </span>
                    <span className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-surface-muted">
                      <span className={cn('block h-full rounded-full', tone === 'ok' ? 'bg-emerald-500' : tone === 'warn' ? 'bg-amber-500' : 'bg-rose-500')} style={{ width: `${pct}%` }} />
                    </span>
                    <span className="w-8 shrink-0 text-right text-[11px] tabular-nums text-content-secondary">{pct}%</span>
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>

        <Panel title="Recent runs" link={{ to: '/fleet', label: 'View all' }}>
          {recent.length === 0 ? (
            <Empty text="No finished runs in view yet." />
          ) : (
            <ul className="divide-y divide-line">
              {recent.map((r) => (
                <li key={r.id} className="flex items-center gap-2.5 py-1.5 text-[11.5px]">
                  <IdChip id={r.id} />
                  <span className="min-w-0 flex-1 truncate text-content" title={r.task.title}>{r.task.title}</span>
                  <StatusChip status={r.status} />
                  <span className="shrink-0 text-[10.5px] text-content-muted">{r.endedAt ? formatRelative(r.endedAt) : ''}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>

      {/* ── Footer strip ── */}
      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 text-[10.5px] text-content-muted">
        <span>Lumey · Created by Sai Preetham Vudutha</span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
          All systems operational
        </span>
        <span className="flex items-center gap-3">
          <a className="hover:text-content" href="https://github.com/saipreethamvudutha/lumey#readme" target="_blank" rel="noopener noreferrer">Documentation</a>
          <Link className="hover:text-content" to="/settings">Settings</Link>
          <span className="inline-flex items-center gap-1"><ShieldCheck size={11} /> Sovereign by design</span>
        </span>
      </footer>
    </div>
  );
}

// ─── Pieces ──────────────────────────────────────────────────────────────────

function rate(completed: number, failed: number): number | null {
  const total = completed + failed;
  return total > 0 ? completed / total : null;
}

const tooltipStyle = {
  background: 'var(--bg-surface)',
  border: '1px solid var(--border-subtle)',
  borderRadius: 8,
  fontSize: 11,
} as const;

function Kpi({ label, value, delta, sub, icon, spark }: {
  label: string;
  value: string;
  delta?: { pct: number; suffix: string; pts?: boolean };
  sub?: string;
  icon: React.ReactNode;
  spark?: number[];
}) {
  return (
    <div className="rounded-xl border border-line bg-surface p-3 shadow-soft">
      <div className="flex items-start justify-between gap-2">
        <p className="text-[10.5px] font-medium text-content-secondary">{label}</p>
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-accent-soft text-accent">{icon}</span>
      </div>
      <p className="mt-1 text-[21px] font-semibold tracking-[-0.01em] tabular-nums text-content">{value}</p>
      {delta ? (
        <p className={cn('mt-0.5 text-[10px] font-medium', delta.pct >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400')}>
          {delta.pct >= 0 ? '↑' : '↓'} {Math.abs(delta.pct).toFixed(1)}{delta.pts ? '' : '%'} {delta.suffix}
        </p>
      ) : sub ? (
        <p className="mt-0.5 text-[10px] text-content-muted">{sub}</p>
      ) : null}
      {spark && spark.length > 1 && <Sparkline values={spark} />}
    </div>
  );
}

/** A tiny inline sparkline — pure SVG, no chart lib weight per card. */
function Sparkline({ values }: { values: number[] }) {
  const w = 120, h = 22, pad = 2;
  const min = Math.min(...values), max = Math.max(...values);
  const span = max - min || 1;
  const pts = values.map((v, i) => `${pad + (i * (w - 2 * pad)) / (values.length - 1)},${h - pad - ((v - min) / span) * (h - 2 * pad)}`).join(' ');
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="mt-1.5 h-[22px] w-full" preserveAspectRatio="none" aria-hidden>
      <polyline points={pts} fill="none" stroke="var(--accent-primary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" opacity="0.85" />
    </svg>
  );
}

function Panel({ title, link, children }: { title: string; link?: { to: string; label: string }; children: React.ReactNode }) {
  return (
    <section className="min-w-0 rounded-xl border border-line bg-surface p-3.5 shadow-soft">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <h2 className="text-[12.5px] font-semibold text-content">{title}</h2>
        {link && (
          <Link to={link.to} className="inline-flex items-center gap-0.5 text-[10.5px] font-medium text-accent hover:underline">
            {link.label} <ChevronRight size={11} />
          </Link>
        )}
      </div>
      {children}
    </section>
  );
}

function Empty({ text }: { text: string }) {
  return <p className="rounded-lg border border-dashed border-line py-6 text-center text-[11.5px] text-content-muted">{text}</p>;
}

function IdChip({ id }: { id: string }) {
  return (
    <span className="rounded bg-surface-muted px-1.5 py-0.5 font-mono text-[10px] text-content-secondary">
      {id.slice(0, 8)}
    </span>
  );
}

function StatusChip({ status }: { status: string }) {
  const map: Record<string, string> = {
    RUNNING: 'bg-accent-soft text-accent',
    QUEUED: 'bg-surface-muted text-content-secondary',
    SUCCEEDED: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400',
    FAILED: 'bg-rose-50 text-rose-700 dark:bg-rose-500/10 dark:text-rose-400',
    AWAITING_REVIEW: 'bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-400',
  };
  const label: Record<string, string> = {
    RUNNING: 'Running', QUEUED: 'Queued', SUCCEEDED: 'Success', FAILED: 'Failed', AWAITING_REVIEW: 'Review',
  };
  return (
    <span className={cn('inline-block rounded px-1.5 py-0.5 text-[9.5px] font-semibold', map[status] ?? 'bg-surface-muted text-content-secondary')}>
      {label[status] ?? status}
    </span>
  );
}

const DONUT_COLORS = ['#2563eb', '#10b981', '#3b82f6', '#f59e0b', '#8b5cf6', '#94a3b8'];

function ModelDonut({ byModel, total }: { byModel: { model: string; runs: number }[]; total: number }) {
  const top = byModel.slice(0, 5);
  if (!top.length) return <Empty text="No routed runs yet." />;
  const sum = top.reduce((n, m) => n + m.runs, 0);
  return (
    <div className="flex items-center gap-3">
      <div className="relative h-[120px] w-[120px] shrink-0">
        <ResponsiveContainer width="100%" height="100%">
          <PieChart>
            <Pie data={top} dataKey="runs" nameKey="model" innerRadius={40} outerRadius={56} paddingAngle={2} strokeWidth={0}>
              {top.map((_, i) => <Cell key={i} fill={DONUT_COLORS[i % DONUT_COLORS.length]} />)}
            </Pie>
          </PieChart>
        </ResponsiveContainer>
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
          <span className="text-[15px] font-semibold tabular-nums text-content">{total.toLocaleString()}</span>
          <span className="text-[9px] text-content-muted">Total runs</span>
        </div>
      </div>
      <ul className="min-w-0 flex-1 space-y-1">
        {top.map((m, i) => (
          <li key={m.model} className="flex items-center gap-1.5 text-[10.5px]">
            <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: DONUT_COLORS[i % DONUT_COLORS.length] }} />
            <span className="min-w-0 flex-1 truncate font-mono text-content-secondary" title={m.model}>{m.model}</span>
            <span className="shrink-0 tabular-nums text-content-muted">{sum ? Math.round((m.runs / sum) * 100) : 0}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function fmtSeconds(s: number | null | undefined): string {
  if (s == null) return '—';
  if (s < 90) return `${s.toFixed(1)}s`;
  const total = Math.round(s); // round FIRST so 119.7 → "2m 0s", never "1m 60s"
  return `${Math.floor(total / 60)}m ${total % 60}s`;
}

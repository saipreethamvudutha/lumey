import { useState } from 'react';
import { Gauge, CheckCircle2, Timer, Hourglass, Coins, ShieldQuestion, Cpu, ArrowRight, Activity as ActivityIcon, Wallet } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useObservabilitySummary } from '@/hooks/useObservability';
import { AgentInsights } from '@/components/oversight/AgentInsights';
import { ConcurrencyPanel } from '@/components/observability/ConcurrencyPanel';
import { useGatewaySummary } from '@/hooks/useGateway';
import { fmtUsdMicros } from '@/api/gateway';
import { useFleetActivity } from '@/hooks/useFleet';
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { cn } from '@/lib/cn';

/**
 * Observability (PR3) — the runtime made operable: the KPI row (total runs,
 * success rate, median duration, queue wait, tokens), the 14-day activity
 * line, and per-model health. Prometheus (/metrics) + OTLP traces carry the
 * same signals into Grafana-land; this page is the in-product view.
 */
const WINDOWS = [7, 14, 30] as const;

export function ObservabilityPage() {
  const [days, setDays] = useState<(typeof WINDOWS)[number]>(7);
  const { data: s, isLoading } = useObservabilitySummary(days);
  const { data: gateway } = useGatewaySummary(days);
  const { data: activity } = useFleetActivity(14);

  return (
    <div className="mx-auto w-full max-w-5xl px-4 py-6">
      <header className="mb-1 flex items-center justify-between gap-2">
        <span className="flex items-center gap-2">
          <Gauge size={20} className="text-accent" />
          <h1 className="text-xl font-semibold text-content">Observability</h1>
        </span>
        <div className="flex items-center gap-1 rounded-lg bg-surface-muted p-0.5">
          {WINDOWS.map((w) => (
            <button
              key={w}
              onClick={() => setDays(w)}
              className={cn(
                'rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors',
                days === w ? 'bg-surface text-content shadow-sm' : 'text-content-muted hover:text-content',
              )}
            >
              {w}d
            </button>
          ))}
        </div>
      </header>
      <p className="mb-5 text-[13px] text-content-secondary">
        Runtime health over the last {days} days — the same signals exported to Prometheus
        (<span className="font-mono text-[11px]">/metrics</span>) and OTLP traces.
      </p>

      <div className="mb-6"><AgentInsights days={days} /></div>

      {/* ── Live contention (real-time; independent of the window above) ── */}
      <ConcurrencyPanel />

      {/* ── KPI row ── */}
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-6">
        <Kpi icon={<ActivityIcon size={13} />} label="Total runs" value={s ? String(s.runs.total) : '—'} sub={s ? `${s.runs.active} active` : undefined} loading={isLoading} />
        <Kpi
          icon={<CheckCircle2 size={13} />}
          label="Success rate"
          value={s?.runs.successRate != null ? `${(s.runs.successRate * 100).toFixed(1)}%` : '—'}
          sub={s ? `${s.runs.succeeded} ok · ${s.runs.failed} failed` : undefined}
          tone={s?.runs.successRate != null ? (s.runs.successRate >= 0.9 ? 'good' : s.runs.successRate >= 0.7 ? 'warn' : 'bad') : undefined}
          loading={isLoading}
        />
        <Kpi icon={<Timer size={13} />} label="Median duration" value={fmtSeconds(s?.duration.medianSeconds)} sub={`p95 ${fmtSeconds(s?.duration.p95Seconds)}`} loading={isLoading} />
        <Kpi icon={<Hourglass size={13} />} label="Queue wait" value={fmtSeconds(s?.queueWait.medianSeconds)} sub={`p95 ${fmtSeconds(s?.queueWait.p95Seconds)}`} loading={isLoading} />
        <Kpi icon={<Coins size={13} />} label="Tokens" value={s ? compact(s.tokens.total) : '—'} sub={s ? `${compact(s.tokens.input)} in · ${compact(s.tokens.output)} out` : undefined} loading={isLoading} />
        {/* Cost (PR6): estimated spend from the gateway flight recorder —
            sovereign tiers are $0 by construction, so this is the frontier bill. */}
        <Kpi
          icon={<Wallet size={13} />}
          label="Est. cost"
          value={gateway ? fmtUsdMicros(gateway.total.costUsdMicros) : '—'}
          sub={gateway
            ? gateway.total.unpricedRequests > 0
              ? `${gateway.total.unpricedRequests} unpriced req`
              : `${gateway.total.requests} requests`
            : undefined}
          loading={isLoading}
        />
      </div>

      {/* ── HITL backlog callout ── */}
      {s && (s.hitl.pendingApprovals > 0 || s.hitl.pendingClarifications > 0) && (
        <Link
          to="/agent-inbox"
          className="mb-4 flex items-center gap-2 rounded-xl border border-amber-300/70 bg-amber-50/70 px-3.5 py-2.5 text-[12.5px] text-amber-700 transition-colors hover:border-amber-400 dark:border-amber-500/30 dark:bg-amber-500/[0.06] dark:text-amber-300"
        >
          <ShieldQuestion size={15} />
          <span className="flex-1">
            {s.hitl.pendingApprovals} approval{s.hitl.pendingApprovals === 1 ? '' : 's'} and{' '}
            {s.hitl.pendingClarifications} question{s.hitl.pendingClarifications === 1 ? '' : 's'} waiting on a human
          </span>
          <ArrowRight size={13} />
        </Link>
      )}

      {/* ── Activity line (shared 14d series) ── */}
      <section className="mb-4 rounded-xl border border-line bg-surface p-4">
        <h2 className="mb-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-content-muted">Run volume · last 14 days</h2>
        {!activity || activity.every((d) => !d.runs && !d.completed && !d.failed) ? (
          <div className="flex h-[140px] items-center justify-center text-[12px] text-content-muted">No runs in the window.</div>
        ) : (
          <ResponsiveContainer width="100%" height={140}>
            <LineChart data={activity.map((d) => ({ ...d, label: d.date.slice(5) }))} margin={{ top: 4, right: 8, left: -22, bottom: 0 }}>
              <CartesianGrid stroke="rgba(148,163,184,0.12)" vertical={false} />
              <XAxis dataKey="label" tick={{ fontSize: 10, fill: '#94a3b8' }} tickLine={false} axisLine={{ stroke: 'rgba(148,163,184,0.2)' }} interval="preserveStartEnd" minTickGap={22} />
              <YAxis tick={{ fontSize: 10, fill: '#94a3b8' }} tickLine={false} axisLine={false} allowDecimals={false} width={34} />
              <Tooltip contentStyle={{ fontSize: 12, borderRadius: 10, border: 'none', backgroundColor: 'rgba(15,23,42,0.95)', color: '#e2e8f0' }} />
              <Line type="monotone" dataKey="runs" name="Runs" stroke="#3b82f6" strokeWidth={2} dot={false} />
              <Line type="monotone" dataKey="completed" name="Completed" stroke="#10b981" strokeWidth={2} dot={false} />
              <Line type="monotone" dataKey="failed" name="Failed" stroke="#f43f5e" strokeWidth={2} dot={false} />
            </LineChart>
          </ResponsiveContainer>
        )}
      </section>

      {/* ── Per-model health ── */}
      <section className="rounded-xl border border-line bg-surface p-4">
        <h2 className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-content-muted">
          <Cpu size={12} className="text-accent" /> Model health · {days}d
        </h2>
        {!s || s.byModel.length === 0 ? (
          <p className="py-6 text-center text-[12px] text-content-muted">No model activity in the window.</p>
        ) : (
          <div className="overflow-hidden rounded-lg border border-line">
            <table className="w-full text-[12px]">
              <thead className="bg-surface-muted text-content-muted">
                <tr>
                  <Th>Model</Th><Th right>Runs</Th><Th right>Failed</Th><Th right>Median</Th><Th right>Tokens</Th>
                </tr>
              </thead>
              <tbody>
                {s.byModel.map((m) => (
                  <tr key={m.model} className="border-t border-line">
                    <Td><span className="font-mono text-[11.5px] text-content">{m.model}</span></Td>
                    <Td right>{m.runs}</Td>
                    <Td right>{m.failed > 0 ? <span className="text-rose-600 dark:text-rose-400">{m.failed}</span> : '—'}</Td>
                    <Td right>{fmtSeconds(m.medianSeconds)}</Td>
                    <Td right>{compact(m.tokens)}</Td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function Kpi({ icon, label, value, sub, tone, loading }: {
  icon: React.ReactNode; label: string; value: string; sub?: string;
  tone?: 'good' | 'warn' | 'bad'; loading?: boolean;
}) {
  return (
    <div className="rounded-xl border border-line bg-surface p-3">
      <p className="flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-wide text-content-muted">{icon}{label}</p>
      <p className={cn(
        'mt-1 text-xl font-semibold tabular-nums',
        tone === 'good' ? 'text-emerald-600 dark:text-emerald-400'
          : tone === 'warn' ? 'text-amber-600 dark:text-amber-400'
          : tone === 'bad' ? 'text-rose-600 dark:text-rose-400'
          : 'text-content',
      )}>
        {loading ? '—' : value}
      </p>
      {sub && <p className="mt-0.5 truncate text-[10.5px] text-content-muted">{sub}</p>}
    </div>
  );
}

function Th({ children, right }: { children: React.ReactNode; right?: boolean }) {
  return <th className={cn('px-3 py-1.5 text-[10px] font-medium uppercase tracking-wide', right ? 'text-right' : 'text-left')}>{children}</th>;
}
function Td({ children, right }: { children: React.ReactNode; right?: boolean }) {
  return <td className={cn('px-3 py-2', right ? 'text-right tabular-nums' : 'text-left')}>{children}</td>;
}

function fmtSeconds(s: number | null | undefined): string {
  if (s == null) return '—';
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`;
  if (s < 3600) return `${(s / 60).toFixed(1)}m`;
  return `${(s / 3600).toFixed(1)}h`;
}

function compact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

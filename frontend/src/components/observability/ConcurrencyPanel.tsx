import { Radio } from 'lucide-react';
import { useConcurrencySnapshot } from '@/hooks/useObservability';
import type { ProviderPressure } from '@/api/observability';
import { cn } from '@/lib/cn';

/**
 * Live contention panel — turns GET /observability/concurrency into something an
 * operator can read without Grafana or curl: who's running vs waiting per
 * project, which projects are fenced at their cap, and which provider is
 * saturated or has an open circuit. Polls every 5s (see useConcurrencySnapshot).
 */
export function ConcurrencyPanel() {
  const { data, isLoading } = useConcurrencySnapshot();

  return (
    <section className="mb-4 rounded-xl border border-line bg-surface p-4">
      <header className="mb-3 flex items-center justify-between gap-2">
        <span className="flex items-center gap-2">
          <Radio size={16} className="text-accent" />
          <h2 className="text-[13px] font-semibold text-content">Live contention</h2>
        </span>
        <span className="flex items-center gap-1.5 text-[10px] text-content-muted">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
          live · 5s
        </span>
      </header>

      {isLoading || !data ? (
        <div className="h-16 animate-pulse rounded-lg bg-surface-muted" />
      ) : (
        <div className="space-y-4">
          {/* Org rollup */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg bg-surface-muted/50 px-3 py-2 text-[12px]">
            <span className="font-medium text-content">Org</span>
            <Stat label="active" value={data.org.active} tone="active" />
            <Stat label="queued" value={data.org.queued} tone="queued" />
            <span className="text-content-muted">cap {data.org.maxConcurrentRuns ?? '∞'}</span>
            {data.org.atOrgCap && <Badge tone="cap">at org cap</Badge>}
          </div>

          {/* Per-project */}
          <div>
            <p className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wide text-content-muted">By project</p>
            {data.projects.length === 0 ? (
              <p className="rounded-lg border border-dashed border-line py-3 text-center text-[11.5px] text-content-muted">
                No active or queued runs right now.
              </p>
            ) : (
              <ul className="divide-y divide-line">
                {data.projects.map((p) => (
                  <li key={p.projectId} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5 text-[11.5px]">
                    <span className="min-w-[120px] flex-1 font-medium text-content">{p.projectName}</span>
                    <Stat label="active" value={p.active} tone="active" />
                    <Stat label="queued" value={p.queued} tone="queued" />
                    <span className="text-content-muted">cap {p.maxConcurrentRuns ?? '∞'}</span>
                    {p.atProjectCap && <Badge tone="cap">at cap</Badge>}
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Provider pressure */}
          <div>
            <p className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wide text-content-muted">Provider pressure</p>
            {data.providers.length === 0 ? (
              <p className="rounded-lg border border-dashed border-line py-3 text-center text-[11.5px] text-content-muted">
                No provider traffic yet.
              </p>
            ) : (
              <ul className="divide-y divide-line">
                {data.providers.map((pr) => (
                  <li key={pr.kind} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5 text-[11.5px]">
                    <span className="min-w-[110px] flex-1 font-mono text-[10.5px] text-content">{pr.kind}</span>
                    <span className="text-content-secondary">
                      {pr.inflight}<span className="text-content-muted">/{pr.maxConcurrent ?? '∞'} in flight</span>
                    </span>
                    {pr.queued > 0 && <Stat label="queued" value={pr.queued} tone="queued" />}
                    <CircuitBadge circuit={pr.circuit} />
                    {pr.saturated && <Badge tone="cap">saturated</Badge>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone: 'active' | 'queued' }) {
  return (
    <span className="flex items-baseline gap-1">
      <span className={cn('font-semibold', tone === 'active' ? 'text-content' : 'text-amber-600 dark:text-amber-400')}>{value}</span>
      <span className="text-[10px] text-content-muted">{label}</span>
    </span>
  );
}

function Badge({ tone, children }: { tone: 'cap'; children: React.ReactNode }) {
  return (
    <span className={cn('rounded px-1.5 py-0.5 text-[9.5px] font-bold uppercase', 'bg-rose-100 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300')}>
      {children}
    </span>
  );
}

function CircuitBadge({ circuit }: { circuit: ProviderPressure['circuit'] }) {
  if (circuit === 'closed') return null; // healthy — no noise
  const map = {
    open: 'bg-rose-100 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300',
    'half-open': 'bg-amber-100 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300',
  } as const;
  return <span className={cn('rounded px-1.5 py-0.5 text-[9.5px] font-bold uppercase', map[circuit])}>circuit {circuit}</span>;
}

import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Radio, Bot, Coins, Activity as ActivityIcon, ArrowRight, Download } from 'lucide-react';
import { useFleetOverview, useFleetRuns } from '@/hooks/useFleet';
import { downloadAuditCsv } from '@/api/audit';
import { Button } from '@/components/ui';
import type { RunStatus } from '@/api/agentRuns';
import { formatRelative } from '@/lib/formatters';
import { cn } from '@/lib/cn';

/** Colour per run status — shared by the distribution chips + the runs table.
 *  Neutral chrome rides the semantic tokens; only the signal hues stay literal. */
const STATUS: Record<RunStatus, { label: string; dot: string; text: string }> = {
  QUEUED: { label: 'Queued', dot: 'bg-gray-400', text: 'text-content-muted' },
  RUNNING: { label: 'Running', dot: 'bg-accent', text: 'text-accent' },
  PAUSED: { label: 'Paused', dot: 'bg-indigo-400', text: 'text-indigo-600 dark:text-indigo-400' },
  AWAITING_INPUT: { label: 'Needs input', dot: 'bg-amber-500', text: 'text-amber-600 dark:text-amber-400' },
  AWAITING_REVIEW: { label: 'Awaiting review', dot: 'bg-amber-500', text: 'text-amber-600 dark:text-amber-400' },
  BLOCKED: { label: 'Blocked', dot: 'bg-rose-500', text: 'text-rose-600 dark:text-rose-400' },
  SUCCEEDED: { label: 'Succeeded', dot: 'bg-emerald-500', text: 'text-emerald-600 dark:text-emerald-400' },
  FAILED: { label: 'Failed', dot: 'bg-rose-500', text: 'text-rose-600 dark:text-rose-400' },
  CANCELLED: { label: 'Cancelled', dot: 'bg-gray-400', text: 'text-content-muted' },
};

export function FleetPage() {
  const { data: overview, isLoading } = useFleetOverview();
  const [statusFilter, setStatusFilter] = useState<RunStatus | ''>('');
  const { data: runs } = useFleetRuns(statusFilter || undefined);
  const [exporting, setExporting] = useState(false);

  const exportAudit = async () => {
    setExporting(true);
    try { await downloadAuditCsv(); } finally { setExporting(false); }
  };

  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6">
      <header className="mb-1 flex items-center justify-between gap-2">
        <span className="flex items-center gap-2">
          <Radio size={20} className="text-accent" />
          <h1 className="text-xl font-semibold text-content">Fleet</h1>
        </span>
        <Button variant="secondary" size="xs" leadingIcon={<Download size={12} />} loading={exporting} onClick={exportAudit}>
          Export audit log
        </Button>
      </header>
      <p className="mb-5 text-[13px] text-content-secondary">
        Every agent run across the system — what's in flight, how it's distributed, and which agents are doing the work.
      </p>

      {/* Stat cards */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat icon={<Radio size={14} />} label="Active runs" value={overview?.totals.active ?? 0} accent loading={isLoading} />
        <Stat icon={<ActivityIcon size={14} />} label="Total runs" value={overview?.totals.total ?? 0} loading={isLoading} />
        <Stat icon={<ActivityIcon size={14} />} label="Last 24h" value={overview?.last24h.runs ?? 0} loading={isLoading} />
        <Stat icon={<Coins size={14} />} label="Tokens" value={overview?.tokens ?? 0} loading={isLoading} />
      </div>

      {/* Lifecycle distribution */}
      {overview && overview.byStatus.length > 0 && (
        <section className="mt-5">
          <h2 className="mb-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-content-muted">Lifecycle</h2>
          <div className="flex flex-wrap gap-1.5">
            {overview.byStatus.map((s) => (
              <span key={s.status} className={cn('inline-flex items-center gap-1.5 rounded-md border border-line bg-surface px-2 py-1 text-[11px]', STATUS[s.status].text)}>
                <span className={cn('h-1.5 w-1.5 rounded-full', STATUS[s.status].dot)} />
                {STATUS[s.status].label}
                <span className="font-semibold text-content">{s.count}</span>
              </span>
            ))}
          </div>
        </section>
      )}

      {/* Per-agent rollup */}
      {overview && overview.agents.length > 0 && (
        <section className="mt-5">
          <h2 className="mb-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-content-muted">Agents</h2>
          <div className="overflow-hidden rounded-lg border border-line">
            <table className="w-full text-[12px]">
              <thead className="bg-surface-muted text-content-muted">
                <tr>
                  <Th>Agent</Th><Th right>Runs</Th><Th right>Active</Th><Th right>Failed</Th><Th right>Tokens</Th>
                </tr>
              </thead>
              <tbody>
                {overview.agents.map((a) => (
                  <tr key={a.agentId} className="border-t border-line">
                    <Td><span className="inline-flex items-center gap-1.5 font-medium text-content"><Bot size={12} className="text-accent" />{a.name}</span></Td>
                    <Td right>{a.runs}</Td>
                    <Td right>{a.active > 0 ? <span className="text-accent">{a.active}</span> : '—'}</Td>
                    <Td right>{a.failed > 0 ? <span className="text-rose-600 dark:text-rose-400">{a.failed}</span> : '—'}</Td>
                    <Td right>{a.tokens.toLocaleString()}</Td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Recent runs */}
      <section className="mt-5">
        <div className="mb-2 flex items-center justify-between">
          <h2 className="text-[10px] font-semibold uppercase tracking-[0.08em] text-content-muted">Recent runs</h2>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as RunStatus | '')}
            className="rounded border border-line bg-surface px-2 py-1 text-[11px] text-content focus:outline-none"
          >
            <option value="">All statuses</option>
            {(Object.keys(STATUS) as RunStatus[]).map((s) => <option key={s} value={s}>{STATUS[s].label}</option>)}
          </select>
        </div>
        {!runs || runs.length === 0 ? (
          <p className="rounded-lg border border-dashed border-line py-10 text-center text-[12px] text-content-muted">
            No runs{statusFilter ? ` with status ${STATUS[statusFilter].label}` : ' yet'}.
          </p>
        ) : (
          <div className="overflow-hidden rounded-lg border border-line">
            <table className="w-full text-[12px]">
              <thead className="bg-surface-muted text-content-muted">
                <tr><Th>Status</Th><Th>Task</Th><Th>Agent</Th><Th>Model</Th><Th right>Tokens</Th><Th right>When</Th></tr>
              </thead>
              <tbody>
                {runs.map((r) => (
                  <tr key={r.id} className="border-t border-line">
                    <Td>
                      <span className={cn('inline-flex items-center gap-1.5', STATUS[r.status].text)}>
                        <span className={cn('h-1.5 w-1.5 rounded-full', STATUS[r.status].dot)} />{STATUS[r.status].label}
                      </span>
                    </Td>
                    <Td>
                      <Link to={`/projects/${r.task.projectId}/tasks/${r.task.id}`} className="group inline-flex items-center gap-1 text-content hover:text-accent">
                        <span className="max-w-[180px] truncate">{r.task.title}</span>
                        <ArrowRight size={11} className="opacity-0 transition group-hover:opacity-100" />
                      </Link>
                    </Td>
                    <Td><span className="text-content-secondary">{r.agent.name}</span></Td>
                    <Td><span className="font-mono text-[11px] text-content-muted">{r.model ?? '—'}</span></Td>
                    <Td right>{r.totalTokens.toLocaleString()}</Td>
                    <Td right><span className="text-content-muted">{formatRelative(r.createdAt)}</span></Td>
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

function Stat({ icon, label, value, accent, loading }: { icon: React.ReactNode; label: string; value: number; accent?: boolean; loading?: boolean }) {
  return (
    <div className={cn('rounded-lg border p-3', accent ? 'border-accent/30 bg-accent-soft' : 'border-line bg-surface')}>
      <p className={cn('flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-wide', accent ? 'text-accent' : 'text-content-muted')}>{icon}{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums text-content">{loading ? '—' : value.toLocaleString()}</p>
    </div>
  );
}

function Th({ children, right }: { children: React.ReactNode; right?: boolean }) {
  return <th className={cn('px-3 py-1.5 text-[10px] font-medium uppercase tracking-wide', right ? 'text-right' : 'text-left')}>{children}</th>;
}
function Td({ children, right }: { children: React.ReactNode; right?: boolean }) {
  return <td className={cn('px-3 py-2', right ? 'text-right tabular-nums' : 'text-left')}>{children}</td>;
}

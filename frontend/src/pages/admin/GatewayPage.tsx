import { useQuery } from '@tanstack/react-query';
import { Waypoints, ShieldCheck, Cpu, Server, Cloud, Coins, Gauge, Lock, ArrowRight, RefreshCw } from 'lucide-react';
import { listModelProviders, checkProvider, type ModelProvider, type ModelProviderKind, type ProviderHealth } from '@/api/models';
import { useFleetOverview } from '@/hooks/useFleet';
import { cn } from '@/lib/cn';

/**
 * AI Gateway — the operations view of Lumey's model-serving plane. Where the
 * Models page is *configuration* (tiers, routing rules), this is *operations*:
 * the sovereign routing order, each tier's live health, and the model mix the
 * fleet is actually being served on. Sovereign-first is the headline: local
 * before self-hosted before frontier.
 */
const KIND_ICON: Record<ModelProviderKind, typeof Cpu> = { LOCAL: Cpu, SELF_HOSTED: Server, FRONTIER: Cloud };
const KIND_LABEL: Record<ModelProviderKind, string> = { LOCAL: 'Local', SELF_HOSTED: 'Self-hosted', FRONTIER: 'Frontier' };
const POSTURE: Record<ModelProviderKind, { tagline: string; privacy: string; cost: string; strength: string; sovereign: boolean }> = {
  LOCAL:       { tagline: 'On-device, fully sovereign',  privacy: 'Private',    cost: 'No API cost',  strength: 'Sovereign',      sovereign: true },
  SELF_HOSTED: { tagline: 'Your infra, your control',    privacy: 'Private',    cost: 'Infra cost',   strength: 'Balanced',       sovereign: true },
  FRONTIER:    { tagline: 'Hosted gateway, controlled',  privacy: 'Controlled', cost: 'API cost',     strength: 'Highest quality', sovereign: false },
};
const ORDER: ModelProviderKind[] = ['LOCAL', 'SELF_HOSTED', 'FRONTIER'];

const HEALTH: Record<ProviderHealth['status'], { label: string; dot: string; text: string }> = {
  healthy:     { label: 'Healthy',     dot: 'bg-emerald-500', text: 'text-emerald-600 dark:text-emerald-400' },
  reachable:   { label: 'Reachable',   dot: 'bg-emerald-500', text: 'text-emerald-600 dark:text-emerald-400' },
  auth_failed: { label: 'Auth failed', dot: 'bg-amber-500',   text: 'text-amber-600 dark:text-amber-400' },
  unreachable: { label: 'Unreachable', dot: 'bg-rose-500',    text: 'text-rose-600 dark:text-rose-400' },
};

export function GatewayPage() {
  const { data: providers, isLoading } = useQuery({ queryKey: ['model-providers'], queryFn: listModelProviders });
  const { data: fleet } = useFleetOverview();
  const byKind = new Map((providers ?? []).map((p) => [p.kind, p]));
  const defaultTier = (providers ?? []).find((p) => p.isDefault)?.kind;

  return (
    <div className="mx-auto w-full max-w-5xl px-4 py-6">
      <header className="mb-1 flex items-center gap-2">
        <Waypoints size={20} className="text-accent" />
        <h1 className="text-xl font-semibold text-content">AI Gateway</h1>
      </header>
      <p className="mb-5 text-[13px] text-content-secondary">
        Every model request, routed <span className="font-medium text-content">sovereign-first</span> — local before
        self-hosted before frontier, with automatic fall-through to the next configured tier.
      </p>

      {/* ── Sovereign routing lane ── */}
      <section className="mb-5 rounded-xl border border-line bg-surface p-4">
        <h2 className="mb-3 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-content-muted">
          <ShieldCheck size={13} className="text-accent" /> Sovereign routing order
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          {ORDER.map((kind, i) => {
            const p = byKind.get(kind);
            const Icon = KIND_ICON[kind];
            const isDefault = defaultTier === kind;
            return (
              <div key={kind} className="flex items-center gap-2">
                <div className={cn(
                  'inline-flex items-center gap-2 rounded-lg border px-3 py-2',
                  isDefault ? 'border-accent/40 bg-accent-soft'
                    : p?.configured ? 'border-line bg-surface-muted'
                    : 'border-dashed border-line bg-surface-muted/40',
                )}>
                  <Icon size={15} className={isDefault ? 'text-accent' : p?.configured ? 'text-content-secondary' : 'text-content-muted'} />
                  <div className="leading-tight">
                    <div className="flex items-center gap-1.5">
                      <span className={cn('text-[12.5px] font-semibold', isDefault ? 'text-accent' : 'text-content')}>{KIND_LABEL[kind]}</span>
                      {isDefault && <span className="rounded bg-accent px-1 py-0.5 text-[8.5px] font-bold uppercase tracking-wide text-white">Default</span>}
                    </div>
                    <span className="text-[10px] text-content-muted">
                      {p?.configured ? (POSTURE[kind].sovereign ? 'Sovereign' : 'Controlled') : 'Not configured'}
                    </span>
                  </div>
                </div>
                {i < ORDER.length - 1 && <ArrowRight size={14} className="text-content-muted" />}
              </div>
            );
          })}
        </div>
      </section>

      {/* ── Tier health lanes ── */}
      <h2 className="mb-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-content-muted">Tier health</h2>
      <div className="mb-5 grid gap-3 sm:grid-cols-3">
        {isLoading
          ? ORDER.map((k) => <div key={k} className="h-40 animate-pulse rounded-xl bg-surface-muted" />)
          : ORDER.map((kind) => <TierCard key={kind} kind={kind} provider={byKind.get(kind)} />)}
      </div>

      {/* ── Live routing mix ── */}
      <RoutingMix byModel={fleet?.byModel ?? []} />
    </div>
  );
}

function TierCard({ kind, provider }: { kind: ModelProviderKind; provider?: ModelProvider }) {
  const Icon = KIND_ICON[kind];
  const posture = POSTURE[kind];
  const configured = !!provider?.configured;

  // Auto-probe configured tiers on mount + every 30s, so the page reads live.
  const health = useQuery({
    queryKey: ['gateway-health', provider?.id],
    queryFn: () => checkProvider(provider!.id),
    enabled: configured && !!provider?.id,
    refetchInterval: 30_000,
    retry: false,
  });
  const h = health.data ? HEALTH[health.data.status] : null;

  return (
    <div className={cn('rounded-xl border p-3.5', configured ? 'border-line bg-surface' : 'border-dashed border-line bg-surface-muted/40')}>
      <div className="mb-2 flex items-center justify-between">
        <span className="inline-flex items-center gap-1.5">
          <span className={cn('flex h-7 w-7 items-center justify-center rounded-lg', configured ? 'bg-accent-soft text-accent' : 'bg-surface-muted text-content-muted')}>
            <Icon size={15} />
          </span>
          <span className="text-[13.5px] font-semibold text-content">{provider?.label ?? KIND_LABEL[kind]}</span>
        </span>
        {configured ? (
          health.isFetching && !h ? (
            <span className="inline-flex items-center gap-1 text-[10px] text-content-muted"><RefreshCw size={10} className="animate-spin" /> probing</span>
          ) : h ? (
            <span className={cn('inline-flex items-center gap-1 text-[10px] font-medium', h.text)}>
              <span className={cn('h-1.5 w-1.5 rounded-full', h.dot)} />
              {h.label}{health.data?.latencyMs != null ? ` · ${health.data.latencyMs}ms` : ''}
            </span>
          ) : null
        ) : (
          <span className="text-[10px] text-content-muted">Not configured</span>
        )}
      </div>

      <p className="mb-2 text-[11px] text-content-secondary">{posture.tagline}</p>

      <dl className="mb-2.5 space-y-1 text-[11px]">
        <div className="flex justify-between gap-2">
          <dt className="text-content-muted">Model</dt>
          <dd className="truncate font-mono text-content">{provider?.model ?? '—'}</dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-content-muted">Endpoint</dt>
          <dd className="truncate font-mono text-content-secondary">{provider?.endpoint ?? '—'}</dd>
        </div>
      </dl>

      <div className="flex flex-wrap gap-1">
        <Chip icon={<Lock size={9} />}>{posture.privacy}</Chip>
        <Chip icon={<Coins size={9} />}>{posture.cost}</Chip>
        <Chip icon={<Gauge size={9} />}>{posture.strength}</Chip>
      </div>
    </div>
  );
}

function Chip({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1 rounded bg-surface-muted px-1.5 py-0.5 text-[9.5px] font-medium text-content-secondary">
      {icon}{children}
    </span>
  );
}

// Model mix served through the gateway — the busiest models as share bars.
const BAR_COLORS = ['#2563eb', '#10b981', '#3b82f6', '#f59e0b', '#8b5cf6', '#94a3b8'];

function RoutingMix({ byModel }: { byModel: { model: string; runs: number }[] }) {
  const total = byModel.reduce((n, m) => n + m.runs, 0);
  const top = byModel.slice(0, 6);

  return (
    <section className="rounded-xl border border-line bg-surface p-4">
      <h2 className="mb-3 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-content-muted">
        <Cpu size={13} className="text-accent" /> Served model mix
      </h2>
      {total === 0 ? (
        <p className="py-4 text-center text-[12px] text-content-muted">No requests served yet.</p>
      ) : (
        <ul className="space-y-2">
          {top.map((m, i) => {
            const pct = Math.round((m.runs / total) * 100);
            return (
              <li key={m.model}>
                <div className="mb-1 flex items-center justify-between text-[11px]">
                  <span className="truncate font-mono text-content-secondary" title={m.model}>{m.model}</span>
                  <span className="shrink-0 tabular-nums text-content-muted">{m.runs.toLocaleString()} · {pct}%</span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-muted">
                  <div className="h-full rounded-full" style={{ width: `${pct}%`, backgroundColor: BAR_COLORS[i % BAR_COLORS.length] }} />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

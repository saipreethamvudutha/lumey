import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Waypoints, ShieldCheck, Cpu, Server, Cloud, Coins, Gauge, Lock, ArrowRight, RefreshCw, Route, ReceiptText, Wallet, Plus, Trash2, ChevronDown, ChevronRight as ChevronRightIcon } from 'lucide-react';
import { AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip as ChartTooltip, ResponsiveContainer } from 'recharts';
import { listModelProviders, checkProvider, type ModelProvider, type ModelProviderKind, type ProviderHealth } from '@/api/models';
import { fmtUsdMicros, listProviderConnections, saveProviderConnection, deleteProviderConnection, type RoutePolicy, type GatewayRequestRow, type ProviderConnection, type TierKind } from '@/api/gateway';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useGatewaySummary, useGatewayRequests, useRoutePolicies, useCreateRoutePolicy, useUpdateRoutePolicy, useDeleteRoutePolicy } from '@/hooks/useGateway';
import { useFleetOverview } from '@/hooks/useFleet';
import { useAuthStore } from '@/stores/authStore';
import { Connections } from '@/components/gateway/Connections';
import { Limits, UsageTable } from '@/components/gateway/Limits';
import { Button, useConfirm } from '@/components/ui';
import { formatRelative } from '@/lib/formatters';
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
        self-hosted before frontier. Health-probed fall-through to the next configured tier is opt-in
        (<code className="text-[12px]">LUMEY_MODEL_FALLBACK</code>); by default a run commits to its chosen tier.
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

      {/* ── Gateway 2.0 (PR6): spend + latency + budget, the flight recorder,
             and the org's routing policies ── */}
      <GatewayOps />
      <div className="mb-6 space-y-6"><Limits /><UsageTable /></div>
      <ProviderConnectionsSection />
      <div className="mb-6"><Connections /></div>
      <RoutePoliciesSection />
      <RequestLog />

      {/* ── Live routing mix ── */}
      <RoutingMix byModel={fleet?.byModel ?? []} />
    </div>
  );
}

// ─── Operations rollup: spend, latency, fallbacks, budget (PR6) ──────────────

function GatewayOps() {
  const [days, setDays] = useState(30);
  const { data: s, isLoading } = useGatewaySummary(days);
  const budget = s?.budget;
  const budgetPct = budget?.orgLimitUsdMicros
    ? Math.min(100, Math.round((budget.orgSpendUsdMicros / budget.orgLimitUsdMicros) * 100))
    : null;

  return (
    <section className="mb-5 rounded-xl border border-line bg-surface p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-content-muted">
          <Wallet size={13} className="text-accent" /> Spend & operations
        </h2>
        <div className="flex gap-1">
          {[7, 30, 90].map((d) => (
            <button key={d} onClick={() => setDays(d)} className={cn(
              'rounded px-2 py-0.5 text-[10.5px] font-medium transition-colors',
              d === days ? 'bg-accent text-white' : 'bg-surface-muted text-content-secondary hover:text-content',
            )}>{d}d</button>
          ))}
        </div>
      </div>

      {isLoading || !s ? (
        <div className="h-40 animate-pulse rounded-lg bg-surface-muted" />
      ) : (
        <>
          <div className="mb-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
            <OpsStat label="Requests" value={s.total.requests.toLocaleString()} sub={`${s.total.errors} errors`} />
            <OpsStat
              label="Estimated spend"
              value={fmtUsdMicros(s.total.costUsdMicros)}
              sub={s.total.unpricedRequests > 0 ? `${s.total.unpricedRequests} unpriced` : 'sovereign = $0'}
            />
            <OpsStat label="Latency p50 / p95" value={`${s.total.latencyP50Ms ?? '—'} / ${s.total.latencyP95Ms ?? '—'} ms`} sub={`${s.total.fallbacks} fallbacks`} />
            {/* "Not reported" is shown as its own state, never as 0%: a provider
                that sends no cache detail is invisible, not uncached, and a
                confident 0% would send someone debugging a cache that is fine. */}
            <OpsStat
              label="Prompt cache"
              value={
                s.total.cacheReportedRequests === 0 || s.total.cacheEligibleInputTokens === 0
                  ? '—'
                  : `${Math.round((s.total.cachedInputTokens / s.total.cacheEligibleInputTokens) * 100)}% hit`
              }
              sub={
                s.total.cacheReportedRequests === 0
                  ? 'provider reports no cache detail'
                  : `${s.total.cachedInputTokens.toLocaleString()} tok cached over ${s.total.cacheReportedRequests.toLocaleString()} req`
              }
            />
            <OpsStat
              label="Frontier budget"
              value={budget?.orgLimitUsdMicros != null ? `${budgetPct}% used` : 'No ceiling'}
              sub={budget?.orgLimitUsdMicros != null
                ? budget.unpricedRequests > 0
                  ? `${budget.unpricedRequests} unpriced req invisible to the ceiling — set LUMEY_MODEL_PRICING`
                  : `${fmtUsdMicros(budget.orgSpendUsdMicros)} of ${fmtUsdMicros(budget.orgLimitUsdMicros)}`
                : 'set one on a route policy'}
              tone={budget && !budget.allowed ? 'bad'
                : (budgetPct != null && budgetPct >= 80) || (budget?.orgLimitUsdMicros != null && (budget?.unpricedRequests ?? 0) > 0) ? 'warn'
                : undefined}
            />
          </div>

          {budgetPct != null && (
            <div className="mb-3 h-1.5 w-full overflow-hidden rounded-full bg-surface-muted" title={`Month-to-date frontier spend vs ceiling`}>
              <div className={cn('h-full rounded-full', budgetPct >= 100 ? 'bg-rose-500' : budgetPct >= 80 ? 'bg-amber-500' : 'bg-accent')} style={{ width: `${budgetPct}%` }} />
            </div>
          )}

          {s.dailyCost.length > 1 && (
            <div className="h-36">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={s.dailyCost.map((d) => ({ ...d, usd: d.usdMicros / 1_000_000 }))} margin={{ top: 4, right: 4, bottom: 0, left: -18 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--color-line)" vertical={false} />
                  <XAxis dataKey="date" tick={{ fontSize: 9.5, fill: 'var(--color-content-muted)' }} tickFormatter={(d: string) => d.slice(5)} axisLine={false} tickLine={false} />
                  <YAxis tick={{ fontSize: 9.5, fill: 'var(--color-content-muted)' }} axisLine={false} tickLine={false} tickFormatter={(v: number) => `$${v}`} />
                  <ChartTooltip
                    contentStyle={{ background: 'var(--color-surface)', border: '1px solid var(--color-line)', borderRadius: 8, fontSize: 11 }}
                    formatter={(value: number) => [`$${Number(value).toFixed(4)}`, 'est. spend']}
                  />
                  <Area type="monotone" dataKey="usd" stroke="#2563eb" fill="#2563eb22" strokeWidth={1.5} />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function OpsStat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: 'warn' | 'bad' }) {
  return (
    <div className="rounded-lg border border-line bg-surface-muted/40 px-3 py-2">
      <p className="text-[10px] font-semibold uppercase tracking-[0.06em] text-content-muted">{label}</p>
      <p className={cn('mt-0.5 text-[15px] font-semibold tabular-nums',
        tone === 'bad' ? 'text-rose-600 dark:text-rose-400' : tone === 'warn' ? 'text-amber-600 dark:text-amber-400' : 'text-content')}>{value}</p>
      {sub && <p className="text-[10px] text-content-muted">{sub}</p>}
    </div>
  );
}

// ─── Provider connections: per-org endpoints + sealed keys (DB-backed) ──────

const TIER_META: Record<TierKind, { label: string; placeholderUrl: string; placeholderModel: string; needsKey: 'no' | 'optional' | 'required' }> = {
  LOCAL: { label: 'Local (Ollama / llama.cpp)', placeholderUrl: 'http://localhost:11434/v1', placeholderModel: 'e.g. ibm/granite4:tiny-h', needsKey: 'no' },
  SELF_HOSTED: { label: 'Self-hosted (vLLM / TGI)', placeholderUrl: 'https://gpu.internal/v1', placeholderModel: 'the name your server lists', needsKey: 'optional' },
  FRONTIER: { label: 'Frontier (OpenRouter / OpenAI-compatible)', placeholderUrl: 'https://openrouter.ai/api/v1', placeholderModel: 'provider/model-name', needsKey: 'required' },
};

function ProviderConnectionsSection() {
  const { data: connections } = useQuery({ queryKey: ['provider-connections'], queryFn: listProviderConnections });
  const isSuperAdmin = useAuthStore((s) => s.user?.role === 'SUPER_ADMIN');
  const byKind = new Map((connections ?? []).map((c) => [c.kind, c]));
  return (
    <section className="mb-5 rounded-xl border border-line bg-surface p-4">
      <h2 className="mb-1 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-content-muted">
        <Lock size={13} className="text-accent" /> Provider connections
      </h2>
      <p className="mb-3 text-[11.5px] text-content-secondary">
        Endpoint, model, and API key per tier — saved here instead of server env vars. Keys are sealed
        (AES-256-GCM) at rest and never shown again. Tiers without a saved connection fall back to the
        deployment environment.
      </p>
      <div className="grid gap-3 md:grid-cols-3">
        {ORDER.map((kind) => (
          <ProviderConnectionCard key={kind} kind={kind} existing={byKind.get(kind)} readOnly={!isSuperAdmin} />
        ))}
      </div>
    </section>
  );
}

export function ProviderConnectionCard({ kind, existing, readOnly }: { kind: TierKind; existing?: ProviderConnection; readOnly: boolean }) {
  const meta = TIER_META[kind];
  const qc = useQueryClient();
  const [baseUrl, setBaseUrl] = useState(existing?.baseUrl ?? '');
  const [model, setModel] = useState(existing?.model ?? '');
  const [apiKey, setApiKey] = useState('');
  const [maxConc, setMaxConc] = useState(existing?.maxConcurrentRequests != null ? String(existing.maxConcurrentRequests) : '');
  const [err, setErr] = useState('');
  const [saved, setSaved] = useState(false);
  const [seeded, setSeeded] = useState(Boolean(existing));
  // The saved connection arrives async — seed the form once, never clobbering
  // in-progress edits afterwards.
  useEffect(() => {
    if (existing && !seeded) {
      setBaseUrl(existing.baseUrl ?? '');
      setModel(existing.model);
      setMaxConc(existing.maxConcurrentRequests != null ? String(existing.maxConcurrentRequests) : '');
      setSeeded(true);
    }
  }, [existing, seeded]);

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ['provider-connections'] });
    void qc.invalidateQueries({ queryKey: ['model-providers'] }); // the tier cards reflect the merged view
  };
  const save = useMutation({
    mutationFn: () => saveProviderConnection(kind, {
      baseUrl: baseUrl.trim() || null,
      model: model.trim(),
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      maxConcurrentRequests: maxConc.trim() === '' ? null : Number(maxConc),
    }),
    onSuccess: () => { setApiKey(''); setErr(''); setSaved(true); setTimeout(() => setSaved(false), 2000); invalidate(); },
    onError: (e: any) => setErr(e.response?.data?.error?.message || 'Could not save the connection'),
  });
  const remove = useMutation({
    mutationFn: () => deleteProviderConnection(kind),
    onSuccess: () => { setBaseUrl(''); setModel(''); setApiKey(''); setErr(''); invalidate(); },
    onError: (e: any) => setErr(e.response?.data?.error?.message || 'Could not remove the connection'),
  });

  const input = 'w-full rounded-md border border-line bg-surface px-2 py-1.5 text-[11.5px] text-content outline-none focus:border-accent disabled:opacity-60';
  return (
    <div className="rounded-lg border border-line bg-surface-muted/40 p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <p className="text-[11.5px] font-semibold text-content">{meta.label}</p>
        {existing ? (
          <span className="rounded-full bg-emerald-100 px-1.5 py-0.5 text-[9px] font-bold uppercase text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">saved</span>
        ) : (
          <span className="rounded-full bg-surface-muted px-1.5 py-0.5 text-[9px] font-bold uppercase text-content-muted">env fallback</span>
        )}
      </div>
      <div className="space-y-1.5">
        <input className={input} disabled={readOnly} placeholder={`endpoint · ${meta.placeholderUrl}`} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
        <input className={input} disabled={readOnly} placeholder={`model · ${meta.placeholderModel}`} value={model} onChange={(e) => setModel(e.target.value)} />
        {meta.needsKey !== 'no' && (
          <input
            className={input}
            disabled={readOnly}
            type="password"
            autoComplete="off"
            placeholder={existing?.hasApiKey ? 'API key saved — enter to replace' : `API key (${meta.needsKey})`}
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
          />
        )}
        {/* Provider admission control: cap in-flight requests to this backend. */}
        <input
          className={input}
          disabled={readOnly}
          type="number"
          min="1"
          step="1"
          placeholder="max concurrent requests · blank = automatic"
          value={maxConc}
          onChange={(e) => setMaxConc(e.target.value)}
        />
      </div>
      {err && <p className="mt-1.5 text-[10.5px] text-rose-600 dark:text-rose-400">{err}</p>}
      {!readOnly && (
        <div className="mt-2 flex items-center gap-2">
          <button
            onClick={() => save.mutate()}
            disabled={save.isPending || !model.trim()}
            className="rounded-md bg-accent px-2.5 py-1 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {existing ? 'Update' : 'Save'}
          </button>
          {existing && (
            <button
              onClick={() => remove.mutate()}
              disabled={remove.isPending}
              className="rounded-md border border-line px-2.5 py-1 text-[11px] font-medium text-content-secondary transition-colors hover:bg-surface-muted"
            >
              Remove
            </button>
          )}
          {saved && <span className="text-[10.5px] font-medium text-emerald-600 dark:text-emerald-400">Saved ✓</span>}
        </div>
      )}
    </div>
  );
}

// ─── Route policies: who goes where, in evaluation order (PR6) ───────────────

const TIER_OPTIONS: ModelProviderKind[] = ['LOCAL', 'SELF_HOSTED', 'FRONTIER'];

function RoutePoliciesSection() {
  const { user } = useAuthStore();
  const isSuperAdmin = user?.role === 'SUPER_ADMIN';
  const { data: policies, isLoading } = useRoutePolicies();
  const update = useUpdateRoutePolicy();
  const del = useDeleteRoutePolicy();
  const confirm = useConfirm();
  const [creating, setCreating] = useState(false);

  const remove = async (p: RoutePolicy) => {
    if (await confirm({
      title: `Delete policy "${p.name}"?`,
      body: 'Requests it matched fall back to the next policy, or to sovereign-first default routing. Past requests keep their recorded decisions.',
      confirmLabel: 'Delete policy', cancelLabel: 'Keep it', tone: 'danger',
    })) del.mutate(p.id);
  };

  return (
    <section className="mb-5 rounded-xl border border-line bg-surface p-4">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-content-muted">
          <Route size={13} className="text-accent" /> Route policies
        </h2>
        {isSuperAdmin && (
          <Button size="xs" variant="secondary" leadingIcon={<Plus size={12} />} onClick={() => setCreating((v) => !v)}>
            {creating ? 'Close' : 'New policy'}
          </Button>
        )}
      </div>
      <p className="mb-3 text-[11.5px] text-content-secondary">
        Declarative routing: match runs by task type, priority, project, agent, or labels
        (<span className="font-mono text-[10.5px]">risk:high</span>, <span className="font-mono text-[10.5px]">privacy:restricted</span>)
        and send them through an ordered list of tiers. First match wins; no match = sovereign-first default.
        Budgets on a policy cap monthly frontier spend — over-budget requests fall back to local.
      </p>

      {creating && <PolicyForm onDone={() => setCreating(false)} />}

      {isLoading ? (
        <div className="h-16 animate-pulse rounded-lg bg-surface-muted" />
      ) : !policies?.length ? (
        !creating && (
          <p className="rounded-lg border border-dashed border-line py-6 text-center text-[12px] text-content-muted">
            No route policies — every run uses sovereign-first default routing.
          </p>
        )
      ) : (
        <ul className="divide-y divide-line">
          {policies.map((p) => (
            <li key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-[11.5px]">
              <span className={cn('font-semibold', p.enabled ? 'text-content' : 'text-content-muted line-through')}>{p.name}</span>
              <span className="text-content-muted">{describeMatch(p.matchRules)}</span>
              <span className="font-mono text-[10.5px] text-content-secondary">
                {p.orderedTargets.map((t) => t.model ? `${t.kind}:${t.model}` : t.kind).join(' → ')}
              </span>
              {p.fallbackRules?.strict && (
                <span className="rounded bg-violet-50 px-1.5 py-0.5 text-[9.5px] font-semibold text-violet-700 dark:bg-violet-500/10 dark:text-violet-300" title="No silent fallback to another provider/tier">
                  strict
                </span>
              )}
              {p.budgetRules.monthlyUsdMicros != null && (
                <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[9.5px] font-semibold text-amber-700 dark:bg-amber-500/10 dark:text-amber-400">
                  ≤{fmtUsdMicros(p.budgetRules.monthlyUsdMicros)}/mo
                </span>
              )}
              {isSuperAdmin && (
                <span className="ml-auto flex items-center gap-1.5">
                  <Button size="xs" variant="secondary" loading={update.isPending}
                    onClick={() => update.mutate({ id: p.id, input: { enabled: !p.enabled } })}>
                    {p.enabled ? 'Disable' : 'Enable'}
                  </Button>
                  <button onClick={() => void remove(p)} className="rounded p-1 text-content-muted transition-colors hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-500/10" aria-label={`Delete ${p.name}`}>
                    <Trash2 size={13} />
                  </button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function describeMatch(rules: RoutePolicy['matchRules']): string {
  const parts: string[] = [];
  if (rules.taskType) parts.push(rules.taskType);
  if (rules.priority) parts.push(rules.priority);
  if (rules.labels?.length) parts.push(rules.labels.join(', '));
  if (rules.agentId) parts.push('one agent');
  if (rules.projectId) parts.push('one project');
  return parts.length ? `for ${parts.join(' · ')}` : 'for all runs';
}

export function PolicyForm({ onDone }: { onDone: () => void }) {
  const create = useCreateRoutePolicy();
  const [form, setForm] = useState({ name: '', taskType: '', labels: '', targets: 'LOCAL', budgetUsd: '', strict: false });
  const [err, setErr] = useState('');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    try {
      const targets = form.targets.split(',').map((t) => t.trim()).filter(Boolean).map((raw) => {
        const [kind, model] = raw.split(':');
        return { kind: kind.toUpperCase() as ModelProviderKind, ...(model ? { model } : {}) };
      });
      await create.mutateAsync({
        name: form.name,
        matchRules: {
          ...(form.taskType ? { taskType: form.taskType } : {}),
          ...(form.labels.trim() ? { labels: form.labels.split(',').map((l) => l.trim()).filter(Boolean) } : {}),
        },
        orderedTargets: targets,
        ...(form.strict ? { fallbackRules: { strict: true } } : {}),
        ...(form.budgetUsd ? { budgetRules: { monthlyUsdMicros: Math.round(Number(form.budgetUsd) * 1_000_000) } } : {}),
      });
      onDone();
    } catch (e2: any) {
      setErr(e2.response?.data?.error?.message || 'Could not create the policy');
    }
  };

  const field = 'w-full rounded-md border border-line bg-surface px-2.5 py-1.5 text-[12.5px] text-content placeholder:text-content-muted focus:border-accent focus:outline-none';

  return (
    <form onSubmit={submit} className="mb-3 space-y-2 rounded-lg border border-accent/30 bg-accent-soft/40 p-3">
      {err && <p className="text-[11.5px] text-rose-600 dark:text-rose-400">{err}</p>}
      <div className="grid gap-2 sm:grid-cols-2">
        <input className={field} placeholder="Name (e.g. frontier for risky bugs)" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
        <select className={field} value={form.taskType} onChange={(e) => setForm({ ...form, taskType: e.target.value })}>
          <option value="">Any task type</option>
          {['FEATURE', 'BUG', 'CHORE', 'SPIKE'].map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
      </div>
      <div className="grid gap-2 sm:grid-cols-3">
        <input className={field} placeholder="Labels (risk:high, …)" value={form.labels} onChange={(e) => setForm({ ...form, labels: e.target.value })} />
        <input className={field} placeholder="Targets: FRONTIER, LOCAL" value={form.targets} onChange={(e) => setForm({ ...form, targets: e.target.value })} required />
        <input className={field} type="number" min="0" step="0.01" placeholder="Monthly frontier budget $" value={form.budgetUsd} onChange={(e) => setForm({ ...form, budgetUsd: e.target.value })} />
      </div>
      <label className="flex items-center gap-2 text-[11px] text-content-secondary">
        <input type="checkbox" className="accent-accent" checked={form.strict} onChange={(e) => setForm({ ...form, strict: e.target.checked })} />
        <span><span className="font-medium text-content">Strict routing</span> — never silently fall back to another provider/tier; a budget or health failure is a hard error unless one of THIS policy's ordered targets can take it.</span>
      </label>
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] leading-snug text-content-secondary">
          Targets are tried in order (e.g. <span className="font-mono">FRONTIER:gpt-4o-mini, LOCAL</span>). Valid tiers: {TIER_OPTIONS.join(', ')}.
        </p>
        <Button type="submit" size="xs" loading={create.isPending}>Create</Button>
      </div>
    </form>
  );
}

// ─── Request log: the flight recorder, with the decision behind each row ─────

function RequestLog() {
  const { data: rows, isLoading } = useGatewayRequests(7, 25);
  const [open, setOpen] = useState<string | null>(null);

  return (
    <section className="mb-5 rounded-xl border border-line bg-surface p-4">
      <h2 className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-content-muted">
        <ReceiptText size={13} className="text-accent" /> Recent model requests
      </h2>
      {isLoading ? (
        <div className="h-16 animate-pulse rounded-lg bg-surface-muted" />
      ) : !rows?.length ? (
        <p className="rounded-lg border border-dashed border-line py-6 text-center text-[12px] text-content-muted">
          No requests recorded yet — dispatch an agent run and its inferences appear here with their route reasons.
        </p>
      ) : (
        <ul className="divide-y divide-line">
          {rows.map((r) => <RequestRow key={r.id} row={r} open={open === r.id} onToggle={() => setOpen(open === r.id ? null : r.id)} />)}
        </ul>
      )}
    </section>
  );
}

function RequestRow({ row, open, onToggle }: { row: GatewayRequestRow; open: boolean; onToggle: () => void }) {
  const d = row.routeDecision;
  return (
    <li className="py-1.5">
      <button onClick={onToggle} className="flex w-full flex-wrap items-center gap-x-2.5 gap-y-0.5 text-left text-[11.5px]">
        {open ? <ChevronDown size={12} className="shrink-0 text-content-muted" /> : <ChevronRightIcon size={12} className="shrink-0 text-content-muted" />}
        <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', row.outcome === 'ok' ? 'bg-emerald-500' : 'bg-rose-500')} />
        <span className="font-mono text-content">{row.model}</span>
        <span className="rounded bg-surface-muted px-1 py-0.5 text-[9px] font-bold uppercase tracking-wide text-content-secondary">{row.providerKind}</span>
        {d.fallback && (
          <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[9.5px] font-semibold text-amber-700 dark:bg-amber-500/10 dark:text-amber-400"
            title={`Fell back from ${d.fallback.from}: ${d.fallback.reason}`}>
            fallback {d.fallback.from}→{d.fallback.to}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-2.5 tabular-nums text-content-muted">
          {row.latencyMs != null && <span>{row.latencyMs}ms</span>}
          {row.inputTokens != null && <span>{(row.inputTokens + (row.outputTokens ?? 0)).toLocaleString()} tok</span>}
          <span>{fmtUsdMicros(row.estimatedCostUsdMicros)}</span>
          <span>{formatRelative(row.createdAt)}</span>
        </span>
      </button>
      {open && (
        <div className="ml-6 mt-1 rounded-md bg-surface-muted/60 px-2.5 py-1.5 text-[11px] text-content-secondary">
          <span className="mr-1.5 rounded bg-accent-soft px-1 py-0.5 text-[9px] font-bold uppercase tracking-wide text-accent">{d.source}</span>
          {d.reason}
          {d.candidatesTried && d.candidatesTried.length > 0 && (
            <span className="text-content-muted"> · tried: {d.candidatesTried.join(', ')}</span>
          )}
        </div>
      )}
    </li>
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

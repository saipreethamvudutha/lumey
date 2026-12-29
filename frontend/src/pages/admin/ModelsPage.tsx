import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Cpu, Server, Cloud, CheckCircle2, CircleDashed, KeyRound, Star, ShieldAlert, Wifi, XCircle,
  ArrowRight, ShieldCheck, Coins, Sparkles, Route, ChevronsRight, TriangleAlert,
} from 'lucide-react';
import { LocalModelSetup } from '@/components/crew/LocalModelSetup';
import { Button } from '@/components/ui';
import { listModelProviders, checkProvider, type ModelProvider, type ModelProviderKind, type ModelReadiness, type ProviderHealth } from '@/api/models';
import { getApiFallback, setApiFallback, type ApiFallbackMode } from '@/api/gateway';
import { useAuthStore } from '@/stores/authStore';
import { cn } from '@/lib/cn';

/**
 * Models & Routing — Lumey's sovereign, three-tier model strategy made visible.
 * Every run routes through one `ModelClient` seam over three tiers in a
 * sovereign-first order (local → self-hosted → frontier). An agent's policy
 * model overrides the default; the rest fall through this order. This page is the
 * platform capability, not a settings screen: the routing chain, each tier's
 * privacy/cost/quality posture, a live reachability check, and the fallback rule.
 */
export function ModelsPage() {
  const { data: providers, isLoading } = useQuery({ queryKey: ['model-providers'], queryFn: listModelProviders });

  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-7">
      <header className="mb-6">
        <div className="flex items-center gap-2.5">
          <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-accent-soft text-accent">
            <Route size={18} />
          </span>
          <div>
            <h1 className="text-[22px] font-semibold tracking-[-0.01em] text-content">Models &amp; Routing</h1>
            <p className="text-[13px] text-content-secondary">
              One seam, three tiers — routed <span className="font-medium text-content">sovereign-first</span>. Your models, your boundary.
            </p>
          </div>
        </div>
      </header>

      <div className="mb-5"><LocalModelSetup /></div>

      {/* Sovereign-first routing chain */}
      <RoutingChain providers={providers} loading={isLoading} />

      {/* Tier cards */}
      {isLoading ? (
        <div className="mt-5 space-y-3">{[0, 1, 2].map((i) => <div key={i} className="h-28 animate-pulse rounded-xl bg-surface-muted" />)}</div>
      ) : (
        <div className="mt-5 space-y-3">
          {providers?.map((p) => <ProviderCard key={p.id} provider={p} />)}
        </div>
      )}

      <ApiFallbackCard hosted={providers?.find((p) => p.kind === 'FRONTIER')} />
      <RoutingRules />
    </div>
  );
}

// ─── Tier metadata: icon + one-liner + posture ────────────────────────────────

const KIND_ICON: Record<ModelProviderKind, typeof Cpu> = { LOCAL: Cpu, SELF_HOSTED: Server, FRONTIER: Cloud };

const POSTURE: Record<ModelProviderKind, {
  tagline: string;
  privacy: string;
  cost: string;
  strength: string;
  sovereign: boolean;
}> = {
  LOCAL: { tagline: 'Air-gapped, on your hardware', privacy: 'Sovereign', cost: 'Zero cost', strength: 'Privacy-first', sovereign: true },
  SELF_HOSTED: { tagline: 'Open-source, on your servers', privacy: 'Sovereign', cost: 'Infra cost', strength: 'Balanced', sovereign: true },
  FRONTIER: { tagline: 'Hosted gateway, controlled', privacy: 'Controlled', cost: 'API cost', strength: 'Highest quality', sovereign: false },
};

const HEALTH: Record<ProviderHealth['status'], { label: string; cls: string; Icon: typeof Wifi }> = {
  healthy: { label: 'Reachable', cls: 'text-emerald-600 dark:text-emerald-400', Icon: CheckCircle2 },
  reachable: { label: 'Reached (unexpected response)', cls: 'text-amber-600 dark:text-amber-400', Icon: Wifi },
  auth_failed: { label: 'Auth failed — check the API key', cls: 'text-rose-600 dark:text-rose-400', Icon: ShieldAlert },
  unreachable: { label: 'Unreachable', cls: 'text-rose-600 dark:text-rose-400', Icon: XCircle },
};

// ─── The routing-order strip ──────────────────────────────────────────────────

function RoutingChain({ providers, loading }: { providers?: ModelProvider[]; loading: boolean }) {
  const order: ModelProviderKind[] = ['LOCAL', 'SELF_HOSTED', 'FRONTIER'];
  const byKind = new Map((providers ?? []).map((p) => [p.kind, p]));
  return (
    <div className="rounded-xl border border-line bg-surface p-4">
      <div className="mb-3 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-content-muted">
        <ChevronsRight size={13} /> Routing order · sovereign-first
      </div>
      <div className="flex items-stretch gap-1.5">
        {order.map((kind, i) => {
          const p = byKind.get(kind);
          const Icon = KIND_ICON[kind];
          const configured = p?.configured ?? false;
          const isDefault = p?.isDefault ?? false;
          return (
            <div key={kind} className="flex flex-1 items-center gap-1.5">
              <div
                className={cn(
                  'flex flex-1 flex-col gap-1 rounded-lg border px-3 py-2.5 transition-colors',
                  configured ? 'border-line-strong bg-surface-muted' : 'border-dashed border-line bg-transparent opacity-60',
                  isDefault && 'ring-1 ring-accent/40 border-accent/40',
                )}
              >
                <div className="flex items-center gap-1.5">
                  <Icon size={14} className={configured ? 'text-accent' : 'text-content-muted'} />
                  <span className="text-[12px] font-semibold text-content">{POSTURE[kind].strength}</span>
                  {isDefault && <Star size={11} className="ml-auto fill-signal text-signal" />}
                </div>
                <span className="truncate text-[11px] text-content-muted">
                  {loading ? '…' : configured ? p?.model : 'not configured'}
                </span>
              </div>
              {i < order.length - 1 && <ArrowRight size={15} className="shrink-0 text-content-muted" />}
            </div>
          );
        })}
      </div>
      <p className="mt-2.5 text-[11.5px] leading-relaxed text-content-secondary">
        A run starts on the first configured tier in this order, so
        <span className="font-medium text-content"> local &amp; self-hosted come first</span>. It moves to the hosted
        model only if you allow that below.
      </p>
    </div>
  );
}

// ─── Tier card ────────────────────────────────────────────────────────────────

function PostureChip({ icon: Icon, children, tone }: { icon: typeof ShieldCheck; children: React.ReactNode; tone: 'sovereign' | 'neutral' | 'quality' }) {
  const cls = {
    sovereign: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400',
    neutral: 'bg-surface-muted text-content-secondary',
    quality: 'bg-accent-soft text-accent',
  }[tone];
  return (
    <span className={cn('inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium', cls)}>
      <Icon size={11} /> {children}
    </span>
  );
}

function ProviderCard({ provider }: { provider: ModelProvider }) {
  const Icon = KIND_ICON[provider.kind];
  const posture = POSTURE[provider.kind];
  const [health, setHealth] = useState<ProviderHealth | null>(null);
  const test = useMutation({ mutationFn: () => checkProvider(provider.id), onSuccess: setHealth });

  return (
    <div
      className={cn(
        'rounded-xl border p-4 transition-colors',
        provider.configured ? 'border-line bg-surface' : 'border-dashed border-line bg-surface-muted/40',
      )}
    >
      <div className="flex items-start gap-3.5">
        <span className={cn(
          'mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg',
          provider.configured ? 'bg-accent-soft text-accent' : 'bg-surface-muted text-content-muted',
        )}>
          <Icon size={17} />
        </span>

        <div className="min-w-0 flex-1">
          {/* Title row */}
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[14.5px] font-semibold text-content">{provider.label}</span>
            {provider.isDefault && (
              <span className="inline-flex items-center gap-1 rounded-full bg-signal/10 px-1.5 py-0.5 text-[10px] font-medium text-signal">
                <Star size={10} className="fill-signal" /> default route
              </span>
            )}
            {provider.requiresKey && (
              <span className="inline-flex items-center gap-1 rounded-full bg-surface-muted px-1.5 py-0.5 text-[10px] font-medium text-content-muted" title="Authenticates with an API key">
                <KeyRound size={10} /> key
              </span>
            )}
            <span className="ml-auto">
              {provider.configured ? (
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                  <CheckCircle2 size={12} /> configured
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-content-muted">
                  <CircleDashed size={12} /> not configured
                </span>
              )}
            </span>
          </div>
          <p className="mt-0.5 text-[12px] text-content-secondary">{posture.tagline}</p>

          {/* Posture chips */}
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            <PostureChip icon={ShieldCheck} tone={posture.sovereign ? 'sovereign' : 'neutral'}>{posture.privacy}</PostureChip>
            <PostureChip icon={Coins} tone="neutral">{posture.cost}</PostureChip>
            <PostureChip icon={Sparkles} tone="quality">{posture.strength}</PostureChip>
          </div>

          {/* Facts */}
          <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12px]">
            <dt className="text-content-muted">Model</dt>
            <dd className="truncate font-mono text-content">{provider.model ?? '—'}</dd>
            <dt className="text-content-muted">Endpoint</dt>
            <dd className="truncate font-mono text-content-secondary">{provider.endpoint ?? '—'}</dd>
          </dl>

          {/* Connectivity check */}
          {provider.configured && (
            <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-line pt-3">
              <Button size="xs" variant="secondary" leadingIcon={<Wifi size={12} />} loading={test.isPending} onClick={() => test.mutate()}>
                Test connection
              </Button>
              {health && (
                <span className={cn('inline-flex items-center gap-1 text-[11px] font-medium', HEALTH[health.status].cls)}>
                  {(() => { const H = HEALTH[health.status].Icon; return <H size={12} />; })()}
                  {HEALTH[health.status].label}
                  {health.latencyMs != null && <span className="text-content-muted">· {health.latencyMs}ms</span>}
                  {health.detail && health.status === 'unreachable' && <span className="text-content-muted">· {health.detail}</span>}
                </span>
              )}
              {test.isError && <span className="text-[11px] text-rose-500">check failed</span>}
            </div>
          )}
          {health?.readiness && <Readiness readiness={health.readiness} />}
        </div>
      </div>
    </div>
  );
}

/** What the check found out about the model itself. */
export function Readiness({ readiness: r }: { readiness: ModelReadiness }) {
  const facts = [
    r.contextWindow != null && `${r.contextWindow.toLocaleString()} token context${r.modelMax && r.modelMax > r.contextWindow ? ` (model supports ${r.modelMax.toLocaleString()})` : ''}`,
    r.supportsTools === true && 'can use tools',
    r.gpuPercent != null && `${r.gpuPercent}% in graphics memory`,
  ].filter((f): f is string => Boolean(f));
  return (
    <div className="mt-2 space-y-1.5 text-[12px]">
      {facts.length > 0 && <p className="text-content-secondary">{facts.join(' · ')}</p>}
      {r.warnings.map((w) => (
        <p key={w} className="flex items-start gap-1.5 text-amber-700 dark:text-amber-400">
          <TriangleAlert size={13} className="mt-0.5 shrink-0" /> <span>{w}</span>
        </p>
      ))}
    </div>
  );
}

// ─── When the local model gets stuck ──────────────────────────────────────────

const FALLBACK_OPTIONS: { mode: ApiFallbackMode; label: string; text: string }[] = [
  { mode: 'off', label: 'Stay local', text: 'The run comes back to you for review. Nothing leaves your network.' },
  { mode: 'ask', label: 'Ask me first', text: 'The run pauses. You approve or decline each move to the hosted model.' },
  { mode: 'auto', label: 'Move by itself', text: 'The run continues on the hosted model, up to your monthly spend limit.' },
];

export function ApiFallbackCard({ hosted }: { hosted?: ModelProvider }) {
  const isSuperAdmin = useAuthStore((s) => s.user?.role === 'SUPER_ADMIN');
  const qc = useQueryClient();
  const { data: mode, isError } = useQuery({ queryKey: ['api-fallback'], queryFn: getApiFallback });
  const save = useMutation({ mutationFn: setApiFallback, onSuccess: (saved) => qc.setQueryData(['api-fallback'], saved) });
  const shown = save.isPending ? save.variables : mode;

  return (
    <fieldset className="mt-5 rounded-xl border border-line bg-surface p-4" disabled={!isSuperAdmin || save.isPending || mode === undefined}>
      <legend className="sr-only">When the local model gets stuck</legend>
      <h2 className="text-[14.5px] font-semibold text-content">When the local model gets stuck</h2>
      <p className="mt-0.5 text-[12px] text-content-secondary">
        For example, when its tests keep failing or it cannot answer. Using the hosted model sends the task and the code the agent reads to that provider.
      </p>
      <div className="mt-3 grid gap-2 sm:grid-cols-3">
        {FALLBACK_OPTIONS.map((o) => (
          <label
            key={o.mode}
            className={cn(
              'flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2.5',
              shown === o.mode ? 'border-accent/50 bg-accent-soft' : 'border-line',
              !isSuperAdmin && 'cursor-default',
            )}
          >
            <input type="radio" name="api-fallback" className="mt-0.5 accent-accent" checked={shown === o.mode} onChange={() => save.mutate(o.mode)} />
            <span>
              <span className="block text-[12.5px] font-medium text-content">{o.label}</span>
              <span className="block text-[11.5px] text-content-secondary">{o.text}</span>
            </span>
          </label>
        ))}
      </div>
      {mode && mode !== 'off' && hosted && !hosted.configured && (
        <p className="mt-2.5 text-[12px] text-amber-700 dark:text-amber-400">No hosted model is set up yet, so runs stay local. Add one on the Gateway page.</p>
      )}
      {!isSuperAdmin && <p className="mt-2.5 text-[11.5px] text-content-muted">Only a super admin can change this.</p>}
      {(isError || save.isError) && <p role="alert" className="mt-2.5 text-[12px] text-rose-600 dark:text-rose-400">{save.isError ? 'Could not save. The setting has not changed.' : 'Could not load this setting.'}</p>}
      <p className="mt-2.5 text-[11.5px] text-content-muted">Tasks with a privacy label and projects under a strict route policy always stay local.</p>
    </fieldset>
  );
}

// ─── How routing decides ──────────────────────────────────────────────────────

function RoutingRules() {
  return (
    <div className="mt-5 rounded-xl border border-line bg-surface-muted/50 p-4">
      <div className="mb-2.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-content-muted">
        <Route size={13} /> How a run picks its model
      </div>
      <ol className="space-y-1.5 text-[12.5px] text-content-secondary">
        <li className="flex gap-2">
          <span className="font-mono text-content-muted">1.</span>
          <span>The agent's <span className="font-medium text-content">policy model</span>, if its tier is configured — a specific agent can pin a specific model.</span>
        </li>
        <li className="flex gap-2">
          <span className="font-mono text-content-muted">2.</span>
          <span>Otherwise the <span className="font-medium text-content">default route</span> (marked ⭐ above).</span>
        </li>
        <li className="flex gap-2">
          <span className="font-mono text-content-muted">3.</span>
          <span>Otherwise the first configured tier, sovereign-first.</span>
        </li>
      </ol>
      <p className="mt-3 border-t border-line pt-3 text-[12px] text-content-secondary">
        <span className="font-medium text-content">Health-probed fallback</span> (opt-in, <code>LUMEY_MODEL_FALLBACK</code>): when enabled, an
        unreachable chosen tier falls through the remaining configured tiers — cached so a burst of runs never storms the endpoints.
        Off by default: a run commits to its chosen tier. Endpoints and keys are never exposed to the browser.
      </p>
    </div>
  );
}

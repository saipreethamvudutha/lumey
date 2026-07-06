import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ShieldCheck, Bot, KeyRound, RotateCw, History, Power, Info } from 'lucide-react';
import { getUsers } from '@/api/users';
import type { EffectivePolicy, PolicyVersion } from '@/api/agentPolicy';
import {
  useEditableAgentPolicy,
  useUpdateAgentPolicy,
  useAgentPolicyVersions,
  useReceiptKeys,
  useRotateReceiptKey,
} from '@/hooks/useGovernance';
import { Button, useConfirm } from '@/components/ui';
import { formatRelative } from '@/lib/formatters';
import { cn } from '@/lib/cn';

/**
 * Governance (PR4) — the admin control plane for what agents are ALLOWED to
 * do, and the cryptographic trust chain behind what they DID:
 *
 *  * per-agent policy editor: kill-switch, tool allowlist, per-run token/step
 *    ceilings, model pin — every save appends an immutable version snapshot;
 *  * the policy's change history (who changed what, when);
 *  * the receipt signing keyring: rotate the active key without invalidating
 *    a single historical receipt (each verifies via its own kid).
 */
export function GovernancePage() {
  const { data: users, isLoading } = useQuery({ queryKey: ['users'], queryFn: () => getUsers() });
  const agents = useMemo(
    () => (users ?? []).filter((u: any) => u.userType === 'AGENT'),
    [users],
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Auto-select the first agent once the list arrives.
  useEffect(() => {
    if (!selectedId && agents.length > 0) setSelectedId(agents[0].id);
  }, [agents, selectedId]);
  const selected = agents.find((a: any) => a.id === selectedId) ?? null;

  return (
    <div className="mx-auto w-full max-w-5xl px-4 py-6">
      <header className="mb-1 flex items-center gap-2">
        <ShieldCheck size={20} className="text-accent" />
        <h1 className="text-xl font-semibold text-content">Governance</h1>
      </header>
      <p className="mb-5 text-[13px] text-content-secondary">
        What each agent is allowed to do — kill-switch, tool allowlist, run ceilings — with an
        immutable change history, plus the signing keys behind tamper-evident run receipts.
      </p>

      <div className="grid gap-4 lg:grid-cols-[240px_1fr]">
        {/* Agent list */}
        <aside>
          <h2 className="mb-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-content-muted">Agents</h2>
          {isLoading ? (
            <div className="h-24 animate-pulse rounded-xl bg-surface-muted" />
          ) : agents.length === 0 ? (
            <p className="rounded-xl border border-dashed border-line p-3 text-[12px] text-content-muted">
              No agent users yet — create one under User Management.
            </p>
          ) : (
            <ul className="space-y-1">
              {agents.map((a: any) => (
                <li key={a.id}>
                  <button
                    onClick={() => setSelectedId(a.id)}
                    className={cn(
                      'flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-[13px] transition-colors',
                      a.id === selectedId
                        ? 'bg-accent-soft font-medium text-accent'
                        : 'text-content-secondary hover:bg-surface-muted hover:text-content',
                    )}
                  >
                    <Bot size={14} className="shrink-0" />
                    <span className="truncate">{a.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </aside>

        {/* Policy editor + history */}
        <section className="min-w-0 space-y-4">
          {selected ? (
            <>
              <PolicyEditor key={selected.id} agentId={selected.id} agentName={selected.name} />
              <VersionHistory agentId={selected.id} />
            </>
          ) : (
            <div className="rounded-xl border border-dashed border-line py-14 text-center text-[13px] text-content-muted">
              Select an agent to edit its policy.
            </div>
          )}
        </section>
      </div>

      <SigningKeysCard />
    </div>
  );
}

// ─── Policy editor — a form over GET/PUT /agents/:id/policy ─────────────────

function PolicyEditor({ agentId, agentName }: { agentId: string; agentName: string }) {
  const { data: policy, isLoading } = useEditableAgentPolicy(agentId);
  const update = useUpdateAgentPolicy(agentId);
  const [form, setForm] = useState<{ enabled: boolean; allowedTools: string; maxRunTokens: string; maxRunSteps: string; subAgentMaxTokens: string; subAgentMaxSteps: string; model: string } | null>(null);
  const [err, setErr] = useState('');
  const [saved, setSaved] = useState(false);

  // Seed the form once the policy arrives (fully-defaulted by the server).
  useEffect(() => {
    if (policy && !form) {
      setForm({
        enabled: policy.enabled,
        allowedTools: policy.allowedTools?.join(', ') ?? '',
        maxRunTokens: policy.maxRunTokens?.toString() ?? '',
        maxRunSteps: policy.maxRunSteps?.toString() ?? '',
        subAgentMaxTokens: policy.subAgentMaxTokens?.toString() ?? '',
        subAgentMaxSteps: policy.subAgentMaxSteps?.toString() ?? '',
        model: policy.model ?? '',
      });
    }
  }, [policy, form]);

  if (isLoading || !form) return <div className="h-48 animate-pulse rounded-xl bg-surface-muted" />;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    setSaved(false);
    const tools = form.allowedTools.split(',').map((t) => t.trim()).filter(Boolean);
    try {
      await update.mutateAsync({
        enabled: form.enabled,
        allowedTools: tools.length ? tools : null,
        maxRunTokens: form.maxRunTokens ? Number(form.maxRunTokens) : null,
        maxRunSteps: form.maxRunSteps ? Number(form.maxRunSteps) : null,
        subAgentMaxTokens: form.subAgentMaxTokens ? Number(form.subAgentMaxTokens) : null,
        subAgentMaxSteps: form.subAgentMaxSteps ? Number(form.subAgentMaxSteps) : null,
        model: form.model.trim() || null,
      });
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (e2: any) {
      setErr(e2.response?.data?.error?.message || 'Could not save the policy');
    }
  };

  const field = 'w-full rounded-md border border-line bg-surface px-2.5 py-1.5 text-[13px] text-content placeholder:text-content-muted focus:border-accent focus:outline-none';

  return (
    <form onSubmit={save} className="rounded-xl border border-line bg-surface p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="text-[14px] font-semibold text-content">Policy — {agentName}</h2>
        {/* Kill-switch: the one control that must read at a glance. */}
        <button
          type="button"
          onClick={() => setForm({ ...form, enabled: !form.enabled })}
          className={cn(
            'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-semibold transition-colors',
            form.enabled
              ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400'
              : 'bg-rose-50 text-rose-700 dark:bg-rose-500/10 dark:text-rose-400',
          )}
        >
          <Power size={12} />
          {form.enabled ? 'Enabled' : 'Disabled — runs blocked'}
        </button>
      </div>

      {err && <p className="mb-2 text-[12px] text-rose-600 dark:text-rose-400">{err}</p>}

      <div className="space-y-2.5">
        <label className="block">
          <span className="mb-1 block text-[11px] font-medium text-content-secondary">
            Tool allowlist <span className="font-normal text-content-muted">(comma-separated; empty = all tools)</span>
          </span>
          <input className={field} placeholder="read_file, write_file, run_tests" value={form.allowedTools} onChange={(e) => setForm({ ...form, allowedTools: e.target.value })} />
        </label>
        <div className="grid gap-2.5 sm:grid-cols-3">
          <label className="block">
            <span className="mb-1 block text-[11px] font-medium text-content-secondary">Max tokens / run</span>
            <input className={field} type="number" min="1" placeholder="runtime default" value={form.maxRunTokens} onChange={(e) => setForm({ ...form, maxRunTokens: e.target.value })} />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] font-medium text-content-secondary">Max steps / run</span>
            <input className={field} type="number" min="1" placeholder="runtime default" value={form.maxRunSteps} onChange={(e) => setForm({ ...form, maxRunSteps: e.target.value })} />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] font-medium text-content-secondary">Model pin</span>
            <input className={field} placeholder="route default" value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} />
          </label>
        </div>
        <div className="grid gap-2.5 sm:grid-cols-3">
          <label className="block">
            <span className="mb-1 block text-[11px] font-medium text-content-secondary">
              Max tokens / sub-agent <span className="font-normal text-content-muted">(default 60,000)</span>
            </span>
            <input className={field} type="number" min="1" placeholder="60000" value={form.subAgentMaxTokens} onChange={(e) => setForm({ ...form, subAgentMaxTokens: e.target.value })} />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] font-medium text-content-secondary">
              Max steps / sub-agent <span className="font-normal text-content-muted">(default 8)</span>
            </span>
            <input className={field} type="number" min="1" placeholder="8" value={form.subAgentMaxSteps} onChange={(e) => setForm({ ...form, subAgentMaxSteps: e.target.value })} />
          </label>
        </div>
      </div>

      <div className="mt-3 flex items-center justify-between gap-2">
        <p className="flex items-start gap-1.5 text-[10.5px] leading-snug text-content-secondary">
          <Info size={11} className="mt-0.5 shrink-0 text-accent" />
          Every save is recorded as an immutable version below — governance changes are always attributable.
        </p>
        <span className="flex items-center gap-2">
          {saved && <span className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400">Saved ✓</span>}
          <Button type="submit" size="xs" loading={update.isPending}>Save policy</Button>
        </span>
      </div>
    </form>
  );
}

// ─── Version history — the immutable audit trail behind the editor ──────────

function VersionHistory({ agentId }: { agentId: string }) {
  const { data: versions, isLoading } = useAgentPolicyVersions(agentId);

  if (isLoading) return <div className="h-16 animate-pulse rounded-xl bg-surface-muted" />;
  if (!versions?.length) {
    return (
      <p className="rounded-xl border border-dashed border-line p-3 text-[12px] text-content-muted">
        No versions yet — the first save creates version 1.
      </p>
    );
  }

  return (
    <div className="rounded-xl border border-line bg-surface p-4">
      <h3 className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold text-content">
        <History size={13} className="text-accent" /> Change history
      </h3>
      <ul className="divide-y divide-line">
        {versions.map((v) => <VersionRow key={v.id} v={v} />)}
      </ul>
    </div>
  );
}

function VersionRow({ v }: { v: PolicyVersion }) {
  const s = v.snapshot as EffectivePolicy;
  return (
    <li className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2 text-[11.5px]">
      <span className="w-8 shrink-0 font-mono font-semibold text-accent">v{v.version}</span>
      <span className="min-w-0 flex-1 text-content-secondary">
        {s.enabled ? 'enabled' : <span className="font-medium text-rose-600 dark:text-rose-400">disabled</span>}
        {' · '}
        {s.allowedTools ? `${s.allowedTools.length} tool${s.allowedTools.length === 1 ? '' : 's'}` : 'all tools'}
        {s.maxRunTokens != null && ` · ≤${s.maxRunTokens.toLocaleString()} tok`}
        {s.maxRunSteps != null && ` · ≤${s.maxRunSteps} steps`}
        {s.model && ` · ${s.model}`}
      </span>
      <span className="shrink-0 text-content-muted">
        {v.changedBy?.name ?? 'system'} · {formatRelative(v.createdAt)}
      </span>
    </li>
  );
}

// ─── Signing keys — receipt keyring + rotation ───────────────────────────────

function SigningKeysCard() {
  const { data: keys, isLoading } = useReceiptKeys();
  const rotate = useRotateReceiptKey();
  const confirm = useConfirm();

  const doRotate = async () => {
    if (await confirm({
      title: 'Rotate the receipt signing key?',
      body: 'The active key is retired and new receipts sign with a fresh key. Every historical receipt remains verifiable — each carries the id of the key that signed it.',
      confirmLabel: 'Rotate key',
      cancelLabel: 'Keep current key',
      tone: 'brand',
    })) {
      rotate.mutate();
    }
  };

  return (
    <section className="mt-6 rounded-xl border border-line bg-surface p-4">
      <div className="mb-1 flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-1.5 text-[14px] font-semibold text-content">
          <KeyRound size={15} className="text-accent" /> Receipt signing keys
        </h2>
        <Button size="xs" variant="secondary" leadingIcon={<RotateCw size={12} />} loading={rotate.isPending} onClick={() => void doRotate()}>
          Rotate key
        </Button>
      </div>
      <p className="mb-3 text-[11.5px] leading-snug text-content-secondary">
        Run receipts are HMAC-signed; these rows are key <em>identifiers</em> only — the key material
        is derived from the server secret at runtime and never stored. Rotation never invalidates
        history: each receipt verifies with the key it names.
      </p>

      {isLoading ? (
        <div className="h-12 animate-pulse rounded-lg bg-surface-muted" />
      ) : (
        <ul className="divide-y divide-line">
          {(keys ?? []).map((k) => (
            <li key={k.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-[11.5px]">
              <span className="font-mono text-content">{k.kid}</span>
              <span
                className={cn(
                  'rounded-full px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-wide',
                  k.status === 'ACTIVE'
                    ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400'
                    : 'bg-surface-muted text-content-muted',
                )}
              >
                {k.status}
              </span>
              <span className="ml-auto text-content-muted">
                {k.status === 'ACTIVE'
                  ? `active ${formatRelative(k.activatedAt ?? k.createdAt)}`
                  : `retired ${k.retiredAt ? formatRelative(k.retiredAt) : ''}`}
              </span>
            </li>
          ))}
          {(keys ?? []).length === 0 && (
            <li className="py-2 text-[11.5px] text-content-muted">
              No keys yet — the first receipt (or a rotation) mints one automatically.
            </li>
          )}
        </ul>
      )}
    </section>
  );
}

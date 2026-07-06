import { useState } from 'react';
import { Building2, Users, FolderKanban, Bot, Puzzle, Pencil, Check, X, Info } from 'lucide-react';
import { useOrganization, useUpdateOrganization, useEntitlements, useSetEntitlement } from '@/hooks/useOrganization';
import type { Organization } from '@/api/organization';
import { useAuthStore } from '@/stores/authStore';
import { UserRole } from '@exargen/shared';
import { Button } from '@/components/ui';
import { formatDate } from '@/lib/formatters';
import { cn } from '@/lib/cn';

/**
 * Organization admin (PR1) — the tenant boundary made visible: identity,
 * usage, and DB-backed module entitlements. Single-org today; this page is
 * already written against "the caller's org", so nothing changes when a
 * second tenant exists.
 */
export function OrganizationPage() {
  const user = useAuthStore((s) => s.user);
  const isSuperAdmin = user?.role === UserRole.SUPER_ADMIN;
  const { data: org, isLoading } = useOrganization();
  const { data: entitlements } = useEntitlements(isSuperAdmin);

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-6">
      <header className="mb-1 flex items-center gap-2">
        <Building2 size={20} className="text-accent" />
        <h1 className="text-xl font-semibold text-content">Organization</h1>
      </header>
      <p className="mb-5 text-[13px] text-content-secondary">
        Lumey's tenant boundary — identity, usage, and which platform modules are enabled here.
      </p>

      {isLoading || !org ? (
        <div className="h-40 animate-pulse rounded-xl bg-surface-muted" />
      ) : (
        <>
          <IdentityCard org={org} editable={isSuperAdmin} />
          {isSuperAdmin && <EntitlementsCard rows={entitlements ?? []} />}
        </>
      )}
    </div>
  );
}

function IdentityCard({ org, editable }: {
  org: NonNullable<ReturnType<typeof useOrganization>['data']>;
  editable: boolean;
}) {
  const update = useUpdateOrganization();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(org.name);

  const save = async () => {
    if (name.trim() && name.trim() !== org.name) {
      await update.mutateAsync({ name: name.trim() });
    }
    setEditing(false);
  };

  return (
    <section className="mb-4 rounded-xl border border-line bg-surface p-4">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div className="min-w-0">
          {editing ? (
            <div className="flex items-center gap-1.5">
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && void save()}
                className="rounded-md border border-line bg-surface px-2 py-1 text-[15px] font-semibold text-content focus:border-accent focus:outline-none"
                autoFocus
              />
              <button onClick={() => void save()} className="rounded p-1 text-emerald-600 hover:bg-surface-muted" aria-label="Save name">
                <Check size={15} />
              </button>
              <button onClick={() => { setName(org.name); setEditing(false); }} className="rounded p-1 text-content-muted hover:bg-surface-muted" aria-label="Cancel">
                <X size={15} />
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <span className="text-[16px] font-semibold text-content">{org.name}</span>
              {editable && (
                <button onClick={() => setEditing(true)} className="rounded p-1 text-content-muted transition-colors hover:bg-surface-muted hover:text-content" aria-label="Rename organization">
                  <Pencil size={13} />
                </button>
              )}
            </div>
          )}
          <p className="mt-0.5 text-[11px] text-content-muted">
            <span className="font-mono">{org.slug}</span> · since {formatDate(org.createdAt)}
          </p>
        </div>
        <span className={cn(
          'shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide',
          org.status === 'ACTIVE'
            ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
            : 'bg-rose-100 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300',
        )}>
          {org.status}
        </span>
      </div>

      <div className="grid grid-cols-3 gap-2">
        <Stat icon={<Users size={13} />} label="Members" value={org.counts.users} />
        <Stat icon={<FolderKanban size={13} />} label="Projects" value={org.counts.projects} />
        <Stat icon={<Bot size={13} />} label="Agents" value={org.counts.agents} />
      </div>

      <ConcurrencyCapRow org={org} />
    </section>
  );
}

/** Fairness knob: how many agent runs this org may have live at once. */
function ConcurrencyCapRow({ org }: { org: Organization }) {
  const update = useUpdateOrganization();
  const [cap, setCap] = useState(org.maxConcurrentRuns?.toString() ?? '');
  const [err, setErr] = useState('');
  const dirty = cap !== (org.maxConcurrentRuns?.toString() ?? '');

  const save = async () => {
    setErr('');
    try {
      await update.mutateAsync({ maxConcurrentRuns: cap.trim() ? Number(cap) : null });
    } catch (e: any) {
      setErr(e.response?.data?.error?.message || 'Could not save the cap');
    }
  };

  return (
    <div className="mt-3 flex flex-wrap items-end gap-2 border-t border-line pt-3">
      <label className="block min-w-[220px] flex-1">
        <span className="mb-1 block text-[11px] font-medium text-content-secondary">
          Max concurrent agent runs <span className="font-normal text-content-muted">(empty = unlimited)</span>
        </span>
        <input
          type="number"
          min="1"
          placeholder="unlimited"
          value={cap}
          onChange={(e) => setCap(e.target.value)}
          className="w-full rounded-md border border-line bg-surface px-2.5 py-1.5 text-[12.5px] text-content outline-none focus:border-accent"
        />
      </label>
      {dirty && (
        <button
          onClick={() => void save()}
          disabled={update.isPending}
          className="rounded-md bg-accent px-3 py-1.5 text-[12px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          Save cap
        </button>
      )}
      {err && <p className="w-full text-[11px] text-rose-600 dark:text-rose-400">{err}</p>}
    </div>
  );
}

function Stat({ icon, label, value }: { icon: React.ReactNode; label: string; value: number }) {
  return (
    <div className="rounded-lg bg-surface-muted px-3 py-2">
      <p className="flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-wide text-content-muted">{icon}{label}</p>
      <p className="mt-0.5 text-lg font-semibold tabular-nums text-content">{value}</p>
    </div>
  );
}

function EntitlementsCard({ rows }: { rows: { moduleKey: string; enabled: boolean; source: 'db' | 'env' }[] }) {
  const setEnt = useSetEntitlement();

  return (
    <section className="rounded-xl border border-line bg-surface p-4">
      <h2 className="mb-1 flex items-center gap-1.5 text-[13px] font-semibold text-content">
        <Puzzle size={14} className="text-accent" /> Module entitlements
      </h2>
      <p className="mb-3 text-[11.5px] text-content-secondary">
        DB-backed per-organization switches (the long-term replacement for the env config —
        keys without a row fall back to <span className="font-mono text-[10.5px]">LUMEY_DISABLED_MODULES</span>).
      </p>

      <ul className="divide-y divide-line">
        {rows.map((r) => (
          <li key={r.moduleKey} className="flex items-center gap-3 py-2.5">
            <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-content">{r.moduleKey}</span>
            <span className={cn(
              'shrink-0 rounded px-1.5 py-0.5 text-[9.5px] font-semibold uppercase tracking-wide',
              r.source === 'db'
                ? 'bg-accent-soft text-accent'
                : 'bg-surface-muted text-content-muted',
            )} title={r.source === 'db' ? 'Explicit org setting' : 'Environment default (no org row yet)'}>
              {r.source}
            </span>
            <Button
              size="xs"
              variant={r.enabled ? 'secondary' : 'primary'}
              loading={setEnt.isPending && setEnt.variables?.moduleKey === r.moduleKey}
              onClick={() => setEnt.mutate({ moduleKey: r.moduleKey, enabled: !r.enabled })}
            >
              {r.enabled ? 'Disable' : 'Enable'}
            </Button>
            <span className={cn(
              'w-14 shrink-0 text-right text-[11px] font-medium',
              r.enabled ? 'text-emerald-600 dark:text-emerald-400' : 'text-content-muted',
            )}>
              {r.enabled ? 'Enabled' : 'Disabled'}
            </span>
          </li>
        ))}
      </ul>

      <p className="mt-3 flex items-start gap-1.5 rounded-lg bg-surface-muted px-3 py-2 text-[11px] leading-relaxed text-content-secondary">
        <Info size={12} className="mt-0.5 shrink-0 text-accent" />
        Module boot honors these on the next backend restart; route mounting follows the same
        restart cycle. Changes are audited.
      </p>
    </section>
  );
}

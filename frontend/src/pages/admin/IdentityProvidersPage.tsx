import { useState } from 'react';
import { Fingerprint, Plus, Trash2, Globe, KeyRound, Info } from 'lucide-react';
import { useIdentityProviders, useCreateIdp, useUpdateIdp, useDeleteIdp } from '@/hooks/useSso';
import type { IdentityProvider } from '@/api/organization';
import { Button, useConfirm } from '@/components/ui';
import { cn } from '@/lib/cn';

/**
 * Identity providers (PR2) — the org's SSO configuration. OIDC first; the
 * SAML shape exists in the schema but isn't a login path yet. Secrets are
 * env-var NAMES resolved on the backend host, so nothing sensitive ever
 * renders here.
 */
export function IdentityProvidersPage() {
  const { data: providers, isLoading } = useIdentityProviders();
  const [creating, setCreating] = useState(false);

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-6">
      <header className="mb-1 flex items-center justify-between gap-2">
        <span className="flex items-center gap-2">
          <Fingerprint size={20} className="text-accent" />
          <h1 className="text-xl font-semibold text-content">Identity providers</h1>
        </span>
        <Button size="xs" leadingIcon={<Plus size={13} />} onClick={() => setCreating((v) => !v)}>
          {creating ? 'Close' : 'Add provider'}
        </Button>
      </header>
      <p className="mb-5 text-[13px] text-content-secondary">
        Single sign-on for this organization. Login routes by email domain; users are
        provisioned just-in-time under the role mapping. Password login stays available for break-glass.
      </p>

      {creating && <CreateForm onDone={() => setCreating(false)} />}

      {isLoading ? (
        <div className="h-32 animate-pulse rounded-xl bg-surface-muted" />
      ) : (providers ?? []).length === 0 && !creating ? (
        <div className="rounded-xl border border-dashed border-line py-10 text-center text-[13px] text-content-muted">
          No identity providers yet — add your Keycloak / Okta / Entra OIDC app to enable SSO.
        </div>
      ) : (
        <ul className="space-y-3">
          {(providers ?? []).map((p) => <ProviderCard key={p.id} provider={p} />)}
        </ul>
      )}
    </div>
  );
}

function ProviderCard({ provider }: { provider: IdentityProvider }) {
  const update = useUpdateIdp();
  const del = useDeleteIdp();
  const confirm = useConfirm();

  const remove = async () => {
    if (await confirm({
      title: `Delete ${provider.name}?`,
      body: 'Linked SSO identities are removed too. Users keep their accounts and can use password login (if set) or re-link on next SSO sign-in.',
      confirmLabel: 'Delete provider',
      cancelLabel: 'Keep it',
      tone: 'danger',
    })) {
      del.mutate(provider.id);
    }
  };

  return (
    <li className={cn('rounded-xl border p-4', provider.isEnabled ? 'border-line bg-surface' : 'border-dashed border-line bg-surface-muted/40')}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-2">
          <span className="text-[14px] font-semibold text-content">{provider.name}</span>
          <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-wide text-accent">{provider.type}</span>
          {!provider.isEnabled && <span className="text-[10px] text-content-muted">disabled</span>}
        </span>
        <span className="flex shrink-0 items-center gap-1.5">
          <Button
            size="xs"
            variant="secondary"
            loading={update.isPending}
            onClick={() => update.mutate({ id: provider.id, input: { isEnabled: !provider.isEnabled } })}
          >
            {provider.isEnabled ? 'Disable' : 'Enable'}
          </Button>
          <button onClick={() => void remove()} className="rounded p-1.5 text-content-muted transition-colors hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-500/10" aria-label="Delete provider">
            <Trash2 size={14} />
          </button>
        </span>
      </div>

      <dl className="space-y-1 text-[11.5px]">
        <div className="flex gap-2">
          <dt className="w-24 shrink-0 text-content-muted">Issuer</dt>
          <dd className="truncate font-mono text-content-secondary">{provider.issuer ?? provider.discoveryUrl ?? '—'}</dd>
        </div>
        <div className="flex gap-2">
          <dt className="w-24 shrink-0 text-content-muted">Client ID</dt>
          <dd className="truncate font-mono text-content-secondary">{provider.clientId ?? '—'}</dd>
        </div>
        <div className="flex gap-2">
          <dt className="w-24 shrink-0 text-content-muted">Secret env</dt>
          <dd className="truncate font-mono text-content-secondary">{provider.clientSecretRef || '—'}</dd>
        </div>
        <div className="flex items-center gap-2">
          <dt className="w-24 shrink-0 text-content-muted">Domains</dt>
          <dd className="flex flex-wrap gap-1">
            {provider.domains.length === 0
              ? <span className="text-content-muted">any (no allowlist)</span>
              : provider.domains.map((d) => (
                  <span key={d} className="inline-flex items-center gap-1 rounded bg-surface-muted px-1.5 py-0.5 font-mono text-[10.5px] text-content-secondary">
                    <Globe size={9} />{d}
                  </span>
                ))}
          </dd>
        </div>
        <div className="flex gap-2">
          <dt className="w-24 shrink-0 text-content-muted">JIT</dt>
          <dd className={provider.jitProvisioning ? 'text-emerald-600 dark:text-emerald-400' : 'text-content-muted'}>
            {provider.jitProvisioning ? 'Provision new users on first sign-in' : 'Existing accounts only'}
          </dd>
        </div>
      </dl>
    </li>
  );
}

function CreateForm({ onDone }: { onDone: () => void }) {
  const create = useCreateIdp();
  const [form, setForm] = useState({ name: '', issuer: '', clientId: '', clientSecretRef: '', domains: '' });
  const [err, setErr] = useState('');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    try {
      await create.mutateAsync({
        name: form.name,
        issuer: form.issuer || null,
        clientId: form.clientId || null,
        clientSecretRef: form.clientSecretRef || null,
        domains: form.domains.split(',').map((d) => d.trim()).filter(Boolean),
      });
      onDone();
    } catch (e2: any) {
      setErr(e2.response?.data?.error?.message || 'Could not create the provider');
    }
  };

  const field = 'w-full rounded-md border border-line bg-surface px-2.5 py-1.5 text-[13px] text-content placeholder:text-content-muted focus:border-accent focus:outline-none';

  return (
    <form onSubmit={submit} className="mb-4 space-y-2.5 rounded-xl border border-accent/30 bg-accent-soft/40 p-4">
      <h2 className="flex items-center gap-1.5 text-[12.5px] font-semibold text-content">
        <KeyRound size={13} className="text-accent" /> New OIDC provider
      </h2>
      {err && <p className="text-[12px] text-rose-600 dark:text-rose-400">{err}</p>}
      <input className={field} placeholder="Name (e.g. Exargen Keycloak)" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
      <input className={field} placeholder="Issuer URL (e.g. https://keycloak.example/realms/main)" value={form.issuer} onChange={(e) => setForm({ ...form, issuer: e.target.value })} required />
      <div className="grid gap-2.5 sm:grid-cols-2">
        <input className={field} placeholder="Client ID" value={form.clientId} onChange={(e) => setForm({ ...form, clientId: e.target.value })} required />
        <input className={field} placeholder="Secret env var name (e.g. KEYCLOAK_SECRET)" value={form.clientSecretRef} onChange={(e) => setForm({ ...form, clientSecretRef: e.target.value })} />
      </div>
      <input className={field} placeholder="Email domains, comma-separated (e.g. exargen.in)" value={form.domains} onChange={(e) => setForm({ ...form, domains: e.target.value })} />
      <div className="flex items-center justify-between gap-2 pt-1">
        <p className="flex items-start gap-1.5 text-[10.5px] leading-snug text-content-secondary">
          <Info size={11} className="mt-0.5 shrink-0 text-accent" />
          The secret itself lives ONLY in the backend environment under that name.
        </p>
        <Button type="submit" size="xs" loading={create.isPending}>Create</Button>
      </div>
    </form>
  );
}

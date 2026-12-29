import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { checkConnection, listConnections, removeConnection, saveConnection, type Connection } from '@/api/gateway';
import { ErrorNote } from '@/components/crew/parts';
import { Section } from '@/components/oversight/parts';
import { Button, Field, Input, Modal, Select, useConfirm } from '@/components/ui';
import { useAuthStore } from '@/stores/authStore';

const KIND = { LOCAL: 'On this computer', SELF_HOSTED: 'Our own server', FRONTIER: 'Hosted, costs money' } as const;

/** Dollars in the form, millionths of a dollar on the server. Empty = not known. */
export const toMicros = (dollars: string): number | null => (dollars.trim() === '' || !Number.isFinite(Number(dollars)) || Number(dollars) < 0 ? null : Math.round(Number(dollars) * 1_000_000));
export const toDollars = (micros: number | null | undefined): string => (micros == null ? '' : String(micros / 1_000_000));

function Editor({ c, onClose }: { c: Connection | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [d, setD] = useState({
    kind: (c?.kind === 'SELF_HOSTED' ? 'SELF_HOSTED' : 'FRONTIER') as 'SELF_HOSTED' | 'FRONTIER', label: c?.label ?? '', baseUrl: c?.baseUrl ?? '', model: c?.model ?? '', apiKey: '', backup: c?.backup ?? false,
    input: toDollars(c?.price?.input), output: toDollars(c?.price?.output), cached: toDollars(c?.price?.cached), max: c?.maxConcurrentRequests?.toString() ?? '',
  });
  const [input, output] = [toMicros(d.input), toMicros(d.output)];
  const half = (input === null) !== (output === null);
  const save = useMutation({
    mutationFn: () => saveConnection(c?.id ?? null, {
      kind: d.kind, label: d.label.trim() || null, baseUrl: d.baseUrl.trim(), model: d.model.trim(), ...(d.apiKey ? { apiKey: d.apiKey } : {}), backup: d.backup,
      price: input === null || output === null ? null : { input, output, cached: toMicros(d.cached) }, maxConcurrentRequests: d.max ? Number(d.max) : null,
    }),
    onSuccess: () => { for (const k of ['provider-connections', 'model-choices', 'model-providers']) void qc.invalidateQueries({ queryKey: [k] }); onClose(); },
  });
  return (
    <Modal open onClose={onClose} size="lg" title={c ? `Change ${c.label ?? c.model}` : 'Add a connection'}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.isPending} disabled={(!d.label.trim() && !c?.main) || !d.model.trim() || !d.baseUrl.trim() || half} onClick={() => save.mutate()}>Save</Button></>}>
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name" required={!c?.main}><Input value={d.label} maxLength={60} placeholder="Second provider" onChange={(e) => setD({ ...d, label: e.target.value })} /></Field>
          <Field label="Kind"><Select disabled={!!c} value={d.kind} onChange={(e) => setD({ ...d, kind: e.target.value as typeof d.kind })}><option value="FRONTIER">{KIND.FRONTIER}</option><option value="SELF_HOSTED">{KIND.SELF_HOSTED}</option></Select></Field>
        </div>
        <Field label="Address" required hint="An address that speaks the OpenAI chat format."><Input value={d.baseUrl} placeholder="https://example.com/v1" onChange={(e) => setD({ ...d, baseUrl: e.target.value })} /></Field>
        <Field label="Model" required><Input value={d.model} onChange={(e) => setD({ ...d, model: e.target.value })} /></Field>
        <Field label="API key" hint={c?.hasApiKey ? 'A key is saved. Enter one only to replace it, or when the address changes.' : 'Stored encrypted and never shown again.'}><Input type="password" autoComplete="off" value={d.apiKey} onChange={(e) => setD({ ...d, apiKey: e.target.value })} /></Field>
        <fieldset><legend className="text-sm font-medium text-content">Price in dollars for a million tokens</legend>
          <div className="mt-1.5 grid gap-3 sm:grid-cols-3">
            {([['input', 'Input'], ['output', 'Output'], ['cached', 'Cached input']] as const).map(([k, label]) => <Field key={k} label={label}><Input type="number" min={0} step="any" value={d[k]} onChange={(e) => setD({ ...d, [k]: e.target.value })} /></Field>)}
          </div>
          <p className={half ? 'mt-1 text-xs text-rose-600 dark:text-rose-400' : 'mt-1 text-xs text-content-secondary'}>{half ? 'Enter both the input and the output price, or neither.' : 'Budgets in dollars count only requests with a known price. Copy these from your provider.'}</p></fieldset>
        <label className="flex items-start gap-2 text-sm text-content"><input type="checkbox" className="mt-1 accent-accent" checked={d.backup} onChange={(e) => setD({ ...d, backup: e.target.checked })} /><span>Use as a backup<span className="block text-xs text-content-secondary">Lumey may start a run here when the main connection of this kind does not answer.</span></span></label>
        <Field label="Requests at the same time" hint="Empty: no limit of its own."><Input type="number" min={1} value={d.max} onChange={(e) => setD({ ...d, max: e.target.value })} /></Field>
        <ErrorNote error={save.error} fallback="Could not save the connection." />
      </div>
    </Modal>
  );
}

function Row({ c, admin, onEdit }: { c: Connection; admin: boolean; onEdit: () => void }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const check = useMutation({ mutationFn: () => checkConnection(c.id) });
  const remove = useMutation({ mutationFn: () => removeConnection(c.id), onSuccess: () => { for (const k of ['provider-connections', 'model-choices']) void qc.invalidateQueries({ queryKey: [k] }); } });
  const name = c.label ?? c.model;
  const h = check.data;
  return (
    <li className="px-4 py-3 text-sm">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-medium text-content">{name}</span><span className="break-all font-mono text-xs text-content-secondary">{c.model}</span>
        {admin && <span className="ml-auto flex gap-1">{!c.main && <Button size="sm" variant="secondary" loading={check.isPending} onClick={() => check.mutate()}>Test</Button>}<Button size="sm" variant="ghost" aria-label={`Change ${name}`} onClick={onEdit}><Pencil size={14} /></Button>
          {!c.main && <Button size="sm" variant="ghost" aria-label={`Remove ${name}`} onClick={async () => { if (await confirm({ title: `Remove ${name}?`, body: 'Its key is deleted. Agents and rules that use it go back to the main connection of its kind.', confirmLabel: 'Remove', tone: 'danger' })) remove.mutate(); }}><Trash2 size={14} /></Button>}</span>}
      </div>
      <p className="text-xs text-content-secondary">{[c.main && 'main connection', KIND[c.kind], c.baseUrl, c.price ? `$${toDollars(c.price.input)} in and $${toDollars(c.price.output)} out per million tokens` : c.kind === 'FRONTIER' && 'price not set', c.backup && 'backup', !c.enabled && 'switched off'].filter(Boolean).join(' · ')}</p>
      {h && <p role="status" className={h.status !== 'healthy' ? 'mt-1 text-xs text-rose-600 dark:text-rose-400' : h.readiness?.warnings.length ? 'mt-1 text-xs text-amber-700 dark:text-amber-400' : 'mt-1 text-xs text-emerald-700 dark:text-emerald-400'}>{h.status === 'healthy' ? [`It answers${h.latencyMs != null ? ` in ${h.latencyMs} ms` : ''}.`, ...(h.readiness?.warnings ?? [])].join(' ') : h.status === 'auth_failed' ? 'It does not accept the key.' : `It does not work: ${h.detail ?? h.status}`}</p>}
      <ErrorNote error={check.error ?? remove.error} fallback="That did not work." />
    </li>
  );
}

/** Every hosted provider and own server, the main ones and those besides them. */
export function Connections() {
  const admin = useAuthStore((s) => s.user?.role === 'SUPER_ADMIN');
  const { data, error } = useQuery({ queryKey: ['provider-connections'], queryFn: listConnections });
  const [edit, setEdit] = useState<Connection | 'new' | null>(null);
  const hosted = data?.filter((c) => c.kind !== 'LOCAL') ?? [];
  return (
    <Section title="Providers and servers" aside={admin && <Button size="sm" variant="secondary" leadingIcon={<Plus size={13} />} onClick={() => setEdit('new')}>Add a connection</Button>}>
      <p className="mb-2 text-sm text-content-secondary">Use several paid providers or servers side by side. Each has its own key, price and limit, and its model can be chosen for any agent, card or rule.</p>
      <ErrorNote error={error} fallback="Could not load the connections." />
      {hosted.length > 0 && <ul className="divide-y divide-line rounded-xl border border-line bg-surface">{hosted.map((c) => <Row key={c.id} c={c} admin={admin} onEdit={() => setEdit(c)} />)}</ul>}
      {edit && <Editor c={edit === 'new' ? null : edit} onClose={() => setEdit(null)} />}
    </Section>
  );
}

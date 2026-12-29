import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { fmtUsdMicros, getUsageBy, listLimits, removeLimit, saveLimit, type GatewayLimit, type LimitScope } from '@/api/gateway';
import { getProjects } from '@/api/projects';
import { getUsers } from '@/api/users';
import { ErrorNote, useCrew } from '@/components/crew/parts';
import { compact, Section } from '@/components/oversight/parts';
import { Button, Field, Input, Modal, Select, useConfirm } from '@/components/ui';
import { cn } from '@/lib/cn';
import { useAuthStore } from '@/stores/authStore';
import { toDollars, toMicros } from './Connections';

const SCOPE: Record<LimitScope, string> = { ORGANIZATION: 'Everybody together', PROJECT: 'One project', TEAM: 'One team', PERSON: 'One person', AGENT: 'One agent' };
const whole = (v: string) => (v.trim() === '' ? null : Math.max(0, Math.round(Number(v))));

function useTargets(scope: LimitScope): { id: string; name: string }[] | undefined {
  const { data: crew } = useCrew();
  const { data: projects } = useQuery({ queryKey: ['projects', 'names'], queryFn: () => getProjects(), enabled: scope === 'PROJECT' });
  const { data: people } = useQuery({ queryKey: ['users', 'people'], queryFn: () => getUsers({ limit: '100' }), enabled: scope === 'PERSON' });
  // Lists come bare or with their page around them.
  const rows = (v: unknown): { id: string; name: string; userType?: string }[] | undefined => (Array.isArray(v) ? v : v && typeof v === 'object' ? rows(Object.values(v).find(Array.isArray)) : undefined);
  if (scope === 'PROJECT') return rows(projects);
  if (scope === 'PERSON') return rows(people)?.filter((p) => p.userType !== 'AGENT');
  return scope === 'TEAM' ? crew?.teams : crew?.agents;
}

function Editor({ l, onClose }: { l: GatewayLimit | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [scope, setScope] = useState<LimitScope>(l?.scope ?? 'PROJECT');
  const [target, setTarget] = useState(l?.scopeId ?? '');
  const [d, setD] = useState({ usd: toDollars(l?.monthlyUsdMicros), tokens: l?.monthlyTokens?.toString() ?? '', rpm: l?.requestsPerMinute?.toString() ?? '', tpm: l?.tokensPerMinute?.toString() ?? '' });
  const targets = useTargets(scope);
  const save = useMutation({
    mutationFn: () => saveLimit({ scope, ...(scope === 'ORGANIZATION' ? {} : { scopeId: target }), monthlyUsdMicros: toMicros(d.usd), monthlyTokens: whole(d.tokens), requestsPerMinute: whole(d.rpm), tokensPerMinute: whole(d.tpm), enabled: l?.enabled ?? true }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['gateway-limits'] }); onClose(); },
  });
  const number = (k: keyof typeof d, label: string, hint?: string) => <Field label={label} hint={hint}><Input type="number" min={k === 'rpm' || k === 'tpm' ? 1 : 0} step={k === 'usd' ? 'any' : 1} value={d[k]} onChange={(e) => setD({ ...d, [k]: e.target.value })} /></Field>;
  return (
    <Modal open onClose={onClose} size="lg" title={l ? `Limit for ${l.name}` : 'Add a limit'}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.isPending} disabled={(scope !== 'ORGANIZATION' && !target) || Object.values(d).every((v) => !v.trim())} onClick={() => save.mutate()}>Save</Button></>}>
      <div className="space-y-4">
        {!l && <div className="grid gap-3 sm:grid-cols-2">
          <Field label="For"><Select value={scope} onChange={(e) => { setScope(e.target.value as LimitScope); setTarget(''); }}>{Object.entries(SCOPE).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field>
          {scope !== 'ORGANIZATION' && <Field label="Which one" required><Select value={target} onChange={(e) => setTarget(e.target.value)}><option value="">Choose</option>{targets?.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</Select></Field>}
        </div>}
        <div className="grid gap-3 sm:grid-cols-2">{number('usd', 'Dollars a month', 'Hosted models only.')}{number('tokens', 'Tokens a month', 'Any model.')}{number('rpm', 'Requests a minute')}{number('tpm', 'Tokens a minute')}</div>
        <p className="text-sm text-content-secondary">Leave a field empty for no limit. At a monthly limit new requests are refused, so work stops until you raise it. At a limit per minute they wait for the next minute.</p>
        <ErrorNote error={save.error} fallback="Could not save the limit." />
      </div>
    </Modal>
  );
}

function Meter({ label, used, max, show }: { label: string; used: number; max: number; show: (n: number) => string }) {
  const share = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 100;
  return (
    <div className="min-w-[150px] flex-1">
      <p className="flex justify-between gap-2 text-xs text-content-secondary"><span>{label}</span><span className="tabular-nums text-content">{show(used)} of {show(max)}</span></p>
      <div role="progressbar" aria-label={label} aria-valuenow={share} aria-valuemin={0} aria-valuemax={100} className="mt-1 h-1.5 overflow-hidden rounded-full bg-surface-muted"><div className={cn('h-full', share >= 100 ? 'bg-rose-500' : share >= 80 ? 'bg-amber-500' : 'bg-accent')} style={{ width: `${share}%` }} /></div>
    </div>
  );
}

export function Limits() {
  const admin = useAuthStore((s) => s.user?.role === 'SUPER_ADMIN');
  const qc = useQueryClient();
  const confirm = useConfirm();
  const { data, error } = useQuery({ queryKey: ['gateway-limits'], queryFn: listLimits, refetchInterval: 15_000 });
  const [edit, setEdit] = useState<GatewayLimit | 'new' | null>(null);
  const done = { onSuccess: () => void qc.invalidateQueries({ queryKey: ['gateway-limits'] }) };
  const remove = useMutation({ mutationFn: removeLimit, ...done });
  const toggle = useMutation({ mutationFn: (l: GatewayLimit) => saveLimit({ scope: l.scope, ...(l.scope === 'ORGANIZATION' ? {} : { scopeId: l.scopeId }), monthlyUsdMicros: l.monthlyUsdMicros, monthlyTokens: l.monthlyTokens, requestsPerMinute: l.requestsPerMinute, tokensPerMinute: l.tokensPerMinute, enabled: !l.enabled }), ...done });
  return (
    <Section title="Limits" aside={admin && <Button size="sm" variant="secondary" leadingIcon={<Plus size={13} />} onClick={() => setEdit('new')}>Add a limit</Button>}>
      <p className="mb-2 text-sm text-content-secondary">Cap what a project, a team, a person or an agent may use. When several apply, all of them must have room.</p>
      <ErrorNote error={error ?? remove.error ?? toggle.error} fallback="That did not work." />
      {!!data?.length && <ul className="divide-y divide-line rounded-xl border border-line bg-surface">{data.map((l) => (
        <li key={l.id} className={cn('px-4 py-3', !l.enabled && 'opacity-60')}>
          <div className="flex flex-wrap items-center gap-2 text-sm"><span className="font-medium text-content">{l.name}</span>{!l.enabled && <span className="text-xs text-content-secondary">switched off</span>}
            {admin && <span className="ml-auto flex gap-1"><Button size="sm" variant="ghost" onClick={() => toggle.mutate(l)}>{l.enabled ? 'Switch off' : 'Switch on'}</Button><Button size="sm" variant="ghost" aria-label={`Change the limit for ${l.name}`} onClick={() => setEdit(l)}><Pencil size={14} /></Button><Button size="sm" variant="ghost" aria-label={`Remove the limit for ${l.name}`} onClick={async () => { if (await confirm({ title: `Remove the limit for ${l.name}?`, body: 'Nothing caps this use any more, except other limits that apply.', confirmLabel: 'Remove', tone: 'danger' })) remove.mutate(l.id); }}><Trash2 size={14} /></Button></span>}</div>
          <div className="mt-2 flex flex-wrap gap-x-6 gap-y-2">
            {l.monthlyUsdMicros !== null && <Meter label="Dollars this month" used={l.used.usdMicros} max={l.monthlyUsdMicros} show={fmtUsdMicros} />}
            {l.monthlyTokens !== null && <Meter label="Tokens this month" used={l.used.tokens} max={l.monthlyTokens} show={compact} />}
            {l.requestsPerMinute !== null && <Meter label="Requests this minute" used={l.used.requestsThisMinute} max={l.requestsPerMinute} show={compact} />}
            {l.tokensPerMinute !== null && <Meter label="Tokens this minute" used={l.used.tokensThisMinute} max={l.tokensPerMinute} show={compact} />}
          </div>
        </li>))}</ul>}
      {edit && <Editor l={edit === 'new' ? null : edit} onClose={() => setEdit(null)} />}
    </Section>
  );
}

const BY = [['PROJECT', 'Project'], ['TEAM', 'Team'], ['PERSON', 'Person'], ['AGENT', 'Agent']] as const;

/** Who used how much, as a table: exact numbers matter more here than a picture. */
export function UsageTable() {
  const [by, setBy] = useState<(typeof BY)[number][0]>('PROJECT');
  const [days, setDays] = useState(30);
  const { data, error } = useQuery({ queryKey: ['gateway-usage', by, days], queryFn: () => getUsageBy(by, days) });
  return (
    <Section title="Who used what" aside={<span className="flex gap-2"><Select aria-label="Group by" className="!w-auto" value={by} onChange={(e) => setBy(e.target.value as typeof by)}>{BY.map(([v, l]) => <option key={v} value={v}>By {l.toLowerCase()}</option>)}</Select><Select aria-label="Time" className="!w-auto" value={days} onChange={(e) => setDays(Number(e.target.value))}>{[7, 30, 90].map((n) => <option key={n} value={n}>Last {n} days</option>)}</Select></span>}>
      <ErrorNote error={error} fallback="Could not load the usage." />
      {data?.length === 0 && <p className="text-sm text-content-secondary">No model requests in this time.</p>}
      {!!data?.length && <div className="overflow-x-auto rounded-xl border border-line bg-surface"><table className="w-full text-sm"><thead className="text-left text-xs text-content-secondary"><tr><th className="px-4 py-2 font-medium">{BY.find(([v]) => v === by)![1]}</th>{['Requests', 'Tokens', 'Cost'].map((h) => <th key={h} className="px-4 py-2 text-right font-medium">{h}</th>)}</tr></thead>
        <tbody className="divide-y divide-line border-t border-line">{data.map((r) => <tr key={r.id ?? 'none'}><td className="px-4 py-2 text-content">{r.name}</td><td className="px-4 py-2 text-right tabular-nums text-content">{r.requests.toLocaleString()}</td><td className="px-4 py-2 text-right tabular-nums text-content">{r.tokens.toLocaleString()}</td><td className="px-4 py-2 text-right tabular-nums text-content">{fmtUsdMicros(r.usdMicros)}</td></tr>)}</tbody></table></div>}
    </Section>
  );
}

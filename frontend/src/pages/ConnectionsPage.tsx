import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, KeyRound, Pencil, Plug, Plus, RefreshCw, Trash2, TriangleAlert } from 'lucide-react';
import { checkMcpServer, createAccessKey, deleteMcpServer, listAccessKeys, listMcpCalls, listMcpServers, revokeAccessKey, saveMcpServer, setMcpTool, type McpServer } from '@/api/mcp';
import { Button, Field, Input, Modal, Select, Textarea, useConfirm } from '@/components/ui';
import { AlertChannels } from '@/components/account/AlertChannels';
import { ErrorNote, ago } from '@/components/crew/parts';
import { cn } from '@/lib/cn';
import { useAuthStore } from '@/stores/authStore';

/** One argument per line: no quoting rules to get wrong. */
const lines = (t: string) => t.split('\n').map((l) => l.trim()).filter(Boolean);

function ServerForm({ server, stdioAllowed, onClose }: { server: McpServer | null; stdioAllowed: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const [transport, setTransport] = useState<'STDIO' | 'HTTP'>(server?.transport ?? (stdioAllowed ? 'STDIO' : 'HTTP'));
  const [name, setName] = useState(server?.name ?? '');
  const [command, setCommand] = useState(server?.command ?? '');
  const [args, setArgs] = useState((server?.args ?? []).join('\n'));
  const [url, setUrl] = useState(server?.url ?? '');
  // A stored secret has no value here: the server never sends it back.
  const [secrets, setSecrets] = useState<{ name: string; value: string; stored: boolean }[]>((server?.secretNames ?? []).map((n) => ({ name: n, value: '', stored: true })));
  const save = useMutation({
    mutationFn: async () => {
      const kept = secrets.filter((s) => s.name.trim());
      const saved = await saveMcpServer(server?.id ?? null, { name: name.trim(), transport, ...(transport === 'STDIO' ? { command: command.trim(), args: lines(args) } : { url: url.trim() }), secrets: Object.fromEntries(kept.map((s) => [s.name.trim(), s.stored && !s.value ? null : s.value])) });
      return server ? checkMcpServer(saved.id) : saved;
    },
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['mcp-servers'] }); onClose(); },
  });
  const edit = (i: number, change: Partial<(typeof secrets)[number]>) => setSecrets(secrets.map((s, j) => (j === i ? { ...s, ...change } : s)));
  return (
    <Modal open onClose={onClose} size="lg" title={server ? `Edit ${server.name}` : 'Add a connection'} footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.isPending} disabled={!name.trim() || (transport === 'STDIO' ? !command.trim() : !url.trim())} onClick={() => save.mutate()}>Save and test</Button></>}>
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name" required><Input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} /></Field>
          <Field label="Where it runs"><Select value={transport} onChange={(e) => setTransport(e.target.value as 'STDIO' | 'HTTP')}>{stdioAllowed && <option value="STDIO">A program on this computer</option>}<option value="HTTP">A web address</option></Select></Field>
        </div>
        {transport === 'STDIO' ? <>
          <p className="flex items-start gap-2 rounded-lg bg-amber-50 p-3 text-sm text-content dark:bg-amber-500/10"><TriangleAlert size={16} className="mt-0.5 shrink-0 text-amber-600" />This program runs on the computer Lumey runs on, with the same rights as Lumey. Only add programs you trust.</p>
          <Field label="Program" required><Input value={command} placeholder="npx" onChange={(e) => setCommand(e.target.value)} className="font-mono" /></Field>
          <Field label="Arguments" hint="One per line."><Textarea rows={3} value={args} onChange={(e) => setArgs(e.target.value)} className="font-mono" /></Field>
        </> : <Field label="Address" required><Input value={url} placeholder="https://example.com/mcp" onChange={(e) => setUrl(e.target.value)} /></Field>}
        <fieldset className="space-y-2"><legend className="text-sm font-medium text-content">{transport === 'STDIO' ? 'Environment variables' : 'Request headers'}</legend>
          <p className="text-xs text-content-secondary">Stored encrypted and never shown again.{transport === 'HTTP' && ' For a token, use the name Authorization and the value Bearer followed by the token.'}</p>
          {secrets.map((s, i) => <div key={i} className="flex gap-2"><Input aria-label="Name" value={s.name} disabled={s.stored} onChange={(e) => edit(i, { name: e.target.value })} className="font-mono" /><Input aria-label="Value" type="password" autoComplete="off" value={s.value} placeholder={s.stored ? 'Stored. Type to replace.' : ''} onChange={(e) => edit(i, { value: e.target.value })} /><Button variant="ghost" aria-label={`Remove ${s.name || 'this entry'}`} onClick={() => setSecrets(secrets.filter((_, j) => j !== i))}><Trash2 size={14} /></Button></div>)}
          <Button size="sm" variant="ghost" leadingIcon={<Plus size={13} />} onClick={() => setSecrets([...secrets, { name: '', value: '', stored: false }])}>Add</Button>
        </fieldset>
        <ErrorNote error={save.error} fallback="Could not save this connection." />
      </div>
    </Modal>
  );
}

function ServerCard({ server, admin, onEdit }: { server: McpServer; admin: boolean; onEdit: () => void }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const done = { onSuccess: () => { void qc.invalidateQueries({ queryKey: ['mcp-servers'] }); } };
  const check = useMutation({ mutationFn: () => checkMcpServer(server.id), ...done });
  const tool = useMutation({ mutationFn: (t: Parameters<typeof setMcpTool>[1]) => setMcpTool(server.id, t), ...done });
  const remove = useMutation({ mutationFn: () => deleteMcpServer(server.id), ...done });
  const box = (label: string, on: boolean, change: (v: boolean) => void) => <label className="flex items-center gap-1.5 whitespace-nowrap text-xs text-content-secondary"><input type="checkbox" className="accent-accent" checked={on} disabled={!admin || tool.isPending} onChange={(e) => change(e.target.checked)} />{label}</label>;
  return (
    <li className="rounded-xl border border-line bg-surface p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className={cn('h-2.5 w-2.5 rounded-full', server.status === 'connected' ? 'bg-emerald-500' : server.status === 'error' ? 'bg-rose-500' : 'bg-slate-400')} /><h3 className="text-sm font-semibold text-content">{server.name}</h3>
        <span className="text-xs text-content-secondary">{server.status === 'connected' ? `Connected${server.latencyMs !== null ? ` in ${server.latencyMs} ms` : ''}` : server.status === 'error' ? 'Not working' : 'Not tested'}{server.checkedAt && `, checked ${ago(server.checkedAt)}`}</span>
        {admin && <span className="ml-auto flex gap-1"><Button size="sm" variant="secondary" leadingIcon={<RefreshCw size={13} />} loading={check.isPending} onClick={() => check.mutate()}>Test</Button><Button size="sm" variant="ghost" aria-label={`Edit ${server.name}`} onClick={onEdit}><Pencil size={14} /></Button><Button size="sm" variant="ghost" aria-label={`Remove ${server.name}`} onClick={async () => { if (await confirm({ title: `Remove ${server.name}?`, body: 'Agents lose its tools and its call history is deleted.', confirmLabel: 'Remove', tone: 'danger' })) remove.mutate(); }}><Trash2 size={14} /></Button></span>}
      </div>
      <p className="mt-1 break-all font-mono text-xs text-content-secondary">{server.transport === 'STDIO' ? [server.command, ...server.args].join(' ') : server.url}</p>
      {server.status === 'error' && server.statusDetail && <p className="mt-2 break-words text-sm text-rose-600 dark:text-rose-400">{server.statusDetail}</p>}
      {server.tools.length > 0 && <ul className="mt-3 divide-y divide-line border-t border-line">{server.tools.map((t) => (
        <li key={t.name} className="py-2"><div className="flex flex-wrap items-center gap-x-4 gap-y-1"><span className="min-w-0 flex-1 break-all font-mono text-sm text-content">{t.name}</span>{box('Allowed', t.enabled, (enabled) => tool.mutate({ name: t.name, enabled }))}{box('Ask me each time', t.needsApproval, (needsApproval) => tool.mutate({ name: t.name, needsApproval }))}{box('Changes nothing', t.readOnly, (readOnly) => tool.mutate({ name: t.name, readOnly }))}</div>
          <p className="mt-0.5 line-clamp-2 text-xs text-content-secondary">{t.description}</p>{t.warning && <p className="mt-1 flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-400"><TriangleAlert size={13} className="mt-0.5 shrink-0" />{t.warning}</p>}</li>))}</ul>}
      <ErrorNote error={check.error ?? tool.error ?? remove.error} fallback="That did not work." />
    </li>
  );
}

function Keys() {
  const qc = useQueryClient();
  const { data: keys } = useQuery({ queryKey: ['access-keys'], queryFn: listAccessKeys });
  const [name, setName] = useState('');
  const [write, setWrite] = useState(false);
  const [days, setDays] = useState('90');
  const refresh = () => { void qc.invalidateQueries({ queryKey: ['access-keys'] }); };
  const create = useMutation({ mutationFn: () => createAccessKey({ name: name.trim(), scopes: write ? ['read', 'write'] : ['read'], days: Number(days) }), onSuccess: () => { setName(''); refresh(); } });
  const revoke = useMutation({ mutationFn: revokeAccessKey, onSuccess: refresh });
  const address = `${(import.meta.env.VITE_API_URL as string | undefined) || window.location.origin}/mcp`;
  return (
    <section aria-labelledby="keys" className="space-y-3">
      <div><h2 id="keys" className="text-base font-semibold text-content">Let other AI tools use Lumey</h2><p className="text-sm text-content-secondary">Lumey is an MCP server too. Another assistant can look at your projects and start missions with a key. Accepting work and approving actions stay with you.</p></div>
      <p className="text-sm text-content-secondary">Address: <code className="break-all text-content">{address}</code></p>
      <form className="flex flex-wrap items-end gap-3 rounded-xl border border-line bg-surface p-4" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
        <Field label="Name of the key" className="min-w-[180px] flex-1"><Input value={name} maxLength={60} placeholder="My editor" onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="It may"><Select value={write ? 'w' : 'r'} onChange={(e) => setWrite(e.target.value === 'w')}><option value="r">Only look</option><option value="w">Look, create tasks and run missions</option></Select></Field>
        <Field label="Valid for"><Select value={days} onChange={(e) => setDays(e.target.value)}><option value="7">7 days</option><option value="30">30 days</option><option value="90">90 days</option><option value="365">1 year</option></Select></Field>
        <Button type="submit" leadingIcon={<KeyRound size={14} />} disabled={!name.trim()} loading={create.isPending}>Create key</Button>
      </form>
      {create.data && <div role="status" className="rounded-xl border border-emerald-500/50 bg-emerald-50 p-4 text-sm text-content dark:bg-emerald-500/10"><p className="font-medium">Copy this key now. It is not shown again.</p><p className="mt-2 flex items-center gap-2"><code className="min-w-0 flex-1 break-all rounded bg-surface px-2 py-1">{create.data.token}</code><Button size="sm" variant="secondary" leadingIcon={<Copy size={13} />} onClick={() => void navigator.clipboard.writeText(create.data!.token)}>Copy</Button></p></div>}
      <ErrorNote error={create.error ?? revoke.error} fallback="That did not work." />
      {!!keys?.length && <ul className="divide-y divide-line rounded-xl border border-line bg-surface">{keys.map((k) => <li key={k.id} className="flex flex-wrap items-center gap-x-3 px-4 py-2.5 text-sm"><span className="font-medium text-content">{k.name}</span><code className="text-xs text-content-secondary">{k.prefix}…</code><span className="text-xs text-content-secondary">{k.scopes.includes('write') ? 'Look and run' : 'Only look'} · {k.lastUsedAt ? `used ${ago(k.lastUsedAt)}` : 'never used'}{k.expiresAt && ` · until ${new Date(k.expiresAt).toLocaleDateString()}`}</span><Button className="ml-auto" size="sm" variant="ghost" onClick={() => revoke.mutate(k.id)}>Revoke</Button></li>)}</ul>}
    </section>
  );
}

export function ConnectionsPage() {
  const admin = useAuthStore((s) => s.user?.role === 'SUPER_ADMIN');
  const { data, error } = useQuery({ queryKey: ['mcp-servers'], queryFn: listMcpServers });
  const { data: calls } = useQuery({ queryKey: ['mcp-calls'], queryFn: listMcpCalls, enabled: admin, refetchInterval: 5_000 });
  const [form, setForm] = useState<McpServer | 'new' | null>(null);
  return (
    <div className="mx-auto w-full max-w-4xl space-y-8 px-4 py-6">
      <section aria-labelledby="servers" className="space-y-3">
        <div className="flex flex-wrap items-start gap-3"><div><h1 id="servers" className="text-2xl font-semibold text-content">Connections</h1><p className="text-sm text-content-secondary">Tools from MCP servers. An agent can use a server only after you switch it on for that agent.</p></div>{admin && <Button className="ml-auto" leadingIcon={<Plus size={15} />} disabled={!data} onClick={() => setForm('new')}>Add</Button>}</div>
        <ErrorNote error={error} fallback="Could not load the connections." />
        {data?.servers.length ? <ul className="space-y-3">{data.servers.map((s) => <ServerCard key={s.id} server={s} admin={admin} onEdit={() => setForm(s)} />)}</ul>
          : data && <p className="flex items-center gap-3 rounded-xl border border-dashed border-line p-6 text-sm text-content-secondary"><Plug size={20} />No connections yet.{!admin && ' A super admin can add one.'}</p>}
      </section>
      {admin && <section aria-labelledby="calls"><h2 id="calls" className="mb-2 text-base font-semibold text-content">Recent calls by agents</h2>
        {calls?.length ? <ul className="divide-y divide-line rounded-xl border border-line bg-surface">{calls.map((c) => <li key={c.id}><details className="px-4 py-2 text-sm"><summary className="cursor-pointer text-content"><span className={cn('mr-2 inline-block h-2 w-2 rounded-full', c.ok ? 'bg-emerald-500' : 'bg-rose-500')} />{c.server.name}: {c.tool} <span className="text-xs text-content-secondary">{c.ok ? 'worked' : 'failed'} · {c.durationMs} ms · {ago(c.at)}</span></summary><pre className="mt-2 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-surface-muted p-2 text-xs text-content-secondary">{c.arguments}{'\n\n'}{c.result}</pre></details></li>)}</ul> : <p className="text-sm text-content-secondary">None yet.</p>}</section>}
      {admin && <AlertChannels />}
      <Keys />
      {form && data && <ServerForm server={form === 'new' ? null : form} stdioAllowed={data.stdioAllowed} onClose={() => setForm(null)} />}
    </div>
  );
}

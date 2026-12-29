import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { listChannels, removeChannel, saveChannel, testChannel, type AlertChannel, type ChannelKind, type MailServer } from '@/api/alerts';
import { ErrorNote } from '@/components/crew/parts';
import { Button, Field, Input, Select, useConfirm } from '@/components/ui';

const PORT = { tls: 465, starttls: 587, none: 25 } as const;
const NAME = { EMAIL: 'Email', SLACK: 'Slack' } as const;

function Channel({ kind, saved }: { kind: ChannelKind; saved?: AlertChannel }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [mail, setMail] = useState<MailServer>(saved?.mail ?? { host: '', port: 465, security: 'tls', user: null, from: '' });
  const [secret, setSecret] = useState('');
  const [app, setApp] = useState('');
  const [details, setDetails] = useState(saved?.includeDetails ?? false);
  useEffect(() => { if (saved?.mail) setMail(saved.mail); setDetails(saved?.includeDetails ?? false); }, [saved?.updatedAt]); // eslint-disable-line react-hooks/exhaustive-deps
  const refresh = () => { for (const k of ['alert-channels', 'my-alerts']) void qc.invalidateQueries({ queryKey: [k] }); };
  const save = useMutation({
    mutationFn: (enabled: boolean) => saveChannel(kind, { enabled, includeDetails: details, ...(secret ? { secret } : {}), ...(kind === 'EMAIL' ? { mail: { ...mail, user: mail.user?.trim() || null } } : app ? { appToken: app } : {}) }),
    onSuccess: () => { setSecret(''); setApp(''); refresh(); },
  });
  const test = useMutation({ mutationFn: () => testChannel(kind), onSettled: refresh });
  const remove = useMutation({ mutationFn: () => removeChannel(kind), onSuccess: refresh });
  const ready = kind === 'EMAIL' ? mail.host.trim() && mail.from.trim() : saved?.hasSecret || secret;
  return (
    <form className="space-y-4 rounded-xl border border-line bg-surface p-4" onSubmit={(e) => { e.preventDefault(); save.mutate(true); }}>
      <div className="flex items-center gap-2"><h3 className="text-sm font-semibold text-content">{NAME[kind]}</h3><span className="text-xs text-content-secondary">{!saved ? 'Not set up' : saved.enabled ? 'On' : 'Off'}</span></div>
      {kind === 'EMAIL' ? <>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_130px_80px]">
          <Field label="Mail server" required><Input value={mail.host} placeholder="smtp.example.com" onChange={(e) => setMail({ ...mail, host: e.target.value })} /></Field>
          <Field label="Encryption"><Select value={mail.security} onChange={(e) => { const security = e.target.value as MailServer['security']; setMail({ ...mail, security, port: PORT[security] }); }}><option value="tls">TLS</option><option value="starttls">STARTTLS</option><option value="none">None (own network)</option></Select></Field>
          <Field label="Port"><Input type="number" min={1} max={65535} value={mail.port} onChange={(e) => setMail({ ...mail, port: Number(e.target.value) })} /></Field>
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Sender" required><Input type="email" value={mail.from} placeholder="lumey@example.com" onChange={(e) => setMail({ ...mail, from: e.target.value })} /></Field>
          <Field label="User name"><Input autoComplete="off" value={mail.user ?? ''} onChange={(e) => setMail({ ...mail, user: e.target.value })} /></Field>
          <Field label="Password"><Input type="password" autoComplete="new-password" placeholder={saved?.hasSecret ? 'Saved' : ''} value={secret} onChange={(e) => setSecret(e.target.value)} /></Field>
        </div></> : <>
        <div><Field label="Bot token" required><Input type="password" autoComplete="off" placeholder={saved?.hasSecret ? 'Saved' : ''} value={secret} onChange={(e) => setSecret(e.target.value)} /></Field><p className="mt-1 text-xs text-content-secondary">Starts with xoxb-. The Slack app needs chat:write, users:read and users:read.email.</p></div>
        <div><Field label="App-level token"><Input type="password" autoComplete="off" placeholder={saved?.hasAppToken ? 'Saved' : ''} value={app} onChange={(e) => setApp(e.target.value)} /></Field><p className="mt-1 text-xs text-content-secondary">Optional, starts with xapp-. With it, people can allow or refuse from Slack. Turn on Socket Mode and Interactivity in the Slack app.</p></div></>}
      <label className="flex items-start gap-2 text-sm text-content"><input type="checkbox" className="mt-1 accent-accent" checked={details} onChange={(e) => setDetails(e.target.checked)} /><span>Put the details in the message<span className="block text-xs text-content-secondary">{`Off: a message only says that something waits. On: titles, questions and commands leave Lumey through ${kind === 'EMAIL' ? 'your mail server' : 'Slack'}${kind === 'SLACK' ? ', which the buttons need' : ''}.`}</span></span></label>
      {saved?.lastError && <p className="break-words text-sm text-rose-600 dark:text-rose-400">Last problem: {saved.lastError}</p>}
      <ErrorNote error={save.error ?? test.error ?? remove.error} fallback="That did not work." />
      {test.data && <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">Sent to {test.data.sentTo}.</p>}
      <div className="flex flex-wrap gap-2"><Button type="submit" size="sm" loading={save.isPending} disabled={!ready}>{saved?.enabled ? 'Save' : 'Save and turn on'}</Button>
        {saved && <><Button type="button" size="sm" variant="secondary" loading={test.isPending} onClick={() => test.mutate()}>Send me a test</Button>{saved.enabled && <Button type="button" size="sm" variant="ghost" onClick={() => save.mutate(false)}>Turn off</Button>}
          <Button type="button" size="sm" variant="ghost" onClick={async () => { if (await confirm({ title: `Remove ${NAME[kind]}?`, body: 'Its passwords and tokens are deleted, and nobody gets alerts through it any more.', confirmLabel: 'Remove', tone: 'danger' })) remove.mutate(); }}>Remove</Button></>}</div>
    </form>
  );
}

/** For super admins: what Lumey may use to reach people. */
export function AlertChannels() {
  const { data, error } = useQuery({ queryKey: ['alert-channels'], queryFn: listChannels });
  return (
    <section aria-labelledby="alerts" className="space-y-3">
      <div><h2 id="alerts" className="text-base font-semibold text-content">Reach people outside Lumey</h2><p className="text-sm text-content-secondary">When an agent waits and nobody is looking, Lumey can send an email or a Slack message. Everybody chooses on their account page whether they want that.</p></div>
      <ErrorNote error={error} fallback="Could not load the channels." />
      {data && <div className="grid items-start gap-4 lg:grid-cols-2">{(['EMAIL', 'SLACK'] as const).map((k) => <Channel key={k} kind={k} saved={data.find((c) => c.kind === k)} />)}</div>}
    </section>
  );
}

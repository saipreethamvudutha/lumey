import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getMyAlerts, saveMyAlerts } from '@/api/alerts';
import { ErrorNote } from '@/components/crew/parts';
import { Button, Field, Select } from '@/components/ui';
import { useNotificationPreferences } from '@/hooks/useNotificationPreferences';

/** How Lumey reaches this person when they are not looking at it. */
export function AlertSettings() {
  const qc = useQueryClient();
  const { data, error } = useQuery({ queryKey: ['my-alerts'], queryFn: getMyAlerts });
  const { data: known } = useNotificationPreferences();
  const [d, setD] = useState<{ email: boolean; slack: boolean; types: string[]; afterMinutes: number } | null>(null);
  useEffect(() => { if (data) setD({ email: data.email, slack: data.slack, types: data.types, afterMinutes: data.afterMinutes }); }, [data]);
  const save = useMutation({ mutationFn: () => saveMyAlerts(d!), onSuccess: (v) => qc.setQueryData(['my-alerts'], v) });
  if (error) return <ErrorNote error={error} fallback="Could not load your alerts." />;
  if (!data || !d) return <div className="h-24 animate-pulse rounded-lg bg-surface-muted motion-reduce:animate-none" />;
  if (!data.available.length && !data.email && !data.slack) return <p className="text-sm text-content-secondary">Email and Slack are not set up yet. A super admin can do that under Connections.</p>;
  const box = (label: string, on: boolean, change: (v: boolean) => void, hint?: string) => (
    <label key={label} className="flex items-start gap-2 text-sm text-content"><input type="checkbox" className="mt-1 accent-accent" checked={on} onChange={(e) => change(e.target.checked)} /><span>{label}{hint && <span className="block text-xs text-content-secondary">{hint}</span>}</span></label>);
  return (
    <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <p className="text-sm text-content-secondary">Hear about it when an agent waits for you and you are not in Lumey.</p>
      <div className="space-y-2">
        {(data.available.includes('EMAIL') || d.email) && box('Email', d.email, (email) => setD({ ...d, email }), 'To the address of your account.')}
        {(data.available.includes('SLACK') || d.slack) && box('Slack', d.slack, (slack) => setD({ ...d, slack }), data.slackButtons ? 'A direct message. You can allow or refuse an action right there.' : 'A direct message with a link.')}
      </div>
      <Field label="Wait before sending" hint="What you see in Lumey within this time is not sent."><Select value={d.afterMinutes} onChange={(e) => setD({ ...d, afterMinutes: Number(e.target.value) })}>{[...new Set([0, 2, 5, 15, 30, 60, d.afterMinutes])].sort((a, b) => a - b).map((n) => <option key={n} value={n}>{n === 0 ? 'Send at once' : n === 60 ? '1 hour' : `${n} minutes`}</option>)}</Select></Field>
      <fieldset className="space-y-2"><legend className="mb-2 text-sm font-medium text-content">Send me</legend>{known?.types.filter((t) => t.category === 'agents' || t.type === 'agent_honeypot' || d.types.includes(t.type)).map((t) => box(t.label, d.types.includes(t.type), (on) => setD({ ...d, types: on ? [...d.types, t.type] : d.types.filter((x) => x !== t.type) })))}</fieldset>
      <ErrorNote error={save.error} fallback="Could not save your alerts." />
      <div className="flex items-center gap-3"><Button type="submit" loading={save.isPending}>Save alerts</Button>{save.isSuccess && <span role="status" className="text-sm text-emerald-700 dark:text-emerald-400">Saved.</span>}</div>
    </form>
  );
}

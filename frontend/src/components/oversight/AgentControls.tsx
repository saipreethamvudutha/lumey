import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import type { Agent } from '@/api/crew';
import { listOverseers, saveAgentSettings, setOwner, type AgentSettings } from '@/api/oversight';
import { ErrorNote } from '@/components/crew/parts';
import { Field, Select } from '@/components/ui';
import { useAgentSkills } from '@/hooks/useAgentSkills';
import { useAuthStore } from '@/stores/authStore';
import { ModelPicker, ModelRuleNote } from './parts';

export const mayControl = (agent: Agent, me: { id: string; role: string } | null) => !!me && (me.role === 'SUPER_ADMIN' || agent.owner?.id === me.id);

function Switch({ label, hint, on, disabled, onChange }: { label: string; hint: string; on: boolean; disabled: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className="flex items-start gap-3 py-2 text-sm">
      <input type="checkbox" role="switch" className="mt-1 h-4 w-4 accent-accent" checked={on} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span><span className="font-medium text-content">{label}</span><span className="block text-xs text-content-secondary">{hint}</span></span>
    </label>
  );
}

/** What the person who oversees an agent can change. Saved at once; the server decides what is allowed. */
export function AgentControls({ agent }: { agent: Agent }) {
  const qc = useQueryClient();
  const me = useAuthStore((s) => s.user);
  const top = me?.role === 'SUPER_ADMIN';
  const mine = mayControl(agent, me);
  const { data: skills } = useAgentSkills();
  const { data: people } = useQuery({ queryKey: ['overseers'], queryFn: listOverseers, enabled: top });
  const [adding, setAdding] = useState('');
  const refresh = () => { for (const k of ['crew', 'crew-agent', 'oversight', 'agent-skills']) void qc.invalidateQueries({ queryKey: [k] }); };
  const save = useMutation({ mutationFn: (s: AgentSettings) => saveAgentSettings(agent.id, s), onSettled: refresh });
  const owner = useMutation({ mutationFn: (id: string | null) => setOwner(agent.id, id), onSettled: refresh });
  const busy = save.isPending || owner.isPending;
  const attached = agent.attachedSkills;
  const free = (skills ?? []).filter((s) => s.enabled && !attached.some((a) => a.id === s.id));
  const model = agent.model ? { tier: agent.modelTier, name: agent.model } : null;

  return (
    <div className="space-y-4" aria-busy={busy}>
      <Field label="Overseen by" hint={top ? 'They answer for this agent, and hear when it needs someone.' : undefined}>
        {top ? <Select aria-label="Overseen by" value={agent.owner?.id ?? ''} disabled={busy} onChange={(e) => owner.mutate(e.target.value || null)}><option value="">Nobody</option>{people?.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</Select>
          : <p className="text-sm text-content">{agent.owner?.name ?? 'Nobody yet'}</p>}
      </Field>
      <Field label="Model">
        {mine ? <ModelPicker value={model} none="Same as the workspace" onChange={(m) => save.mutate({ model: m })} /> : <p className="break-all text-sm text-content">{agent.model ?? 'Same as the workspace'}</p>}
        <ModelRuleNote value={model} agentIds={[agent.id]} />
      </Field>
      <div>
        <p className="mb-1 text-sm font-medium text-content">Skills it works with</p>
        {attached.length ? (
          <ul className="flex flex-wrap gap-1.5">{attached.map((s) => (
            <li key={s.id} className="inline-flex items-center gap-1 rounded-md bg-accent-soft px-2 py-0.5 text-xs text-accent">{s.name}{!s.enabled && ' (off)'}
              {mine && <button type="button" disabled={busy} aria-label={`Take away ${s.name}`} className="ml-0.5 hover:text-content" onClick={() => save.mutate({ skillIds: attached.filter((x) => x.id !== s.id).map((x) => x.id) })}>×</button>}</li>
          ))}</ul>
        ) : <p className="text-sm text-content-secondary">None.</p>}
        {mine && (free.length ? (
          <Select aria-label="Add a skill" className="mt-2" value={adding} disabled={busy} onChange={(e) => { setAdding(''); if (e.target.value) save.mutate({ skillIds: [...attached.map((x) => x.id), e.target.value] }); }}>
            <option value="">Add a skill…</option>{free.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </Select>
        ) : <Link to="/skills" className="mt-1 inline-block text-xs font-medium text-accent hover:underline">Write a new skill</Link>)}
        <p className="mt-1 text-xs text-content-secondary">A skill guides how it works. It never gives it more permissions.</p>
      </div>
      <div className="divide-y divide-line rounded-lg border border-line px-3">
        <Switch label="May move its card" hint="Across the board while it works, never to Done. Every move is recorded." on={agent.canMoveCards} disabled={!mine || busy} onChange={(on) => save.mutate({ canMoveCards: on })} />
        <Switch label="May start work by itself" hint={`Picks up ready cards assigned to it, day or night.${top ? '' : ' A super admin turns this on; you can turn it off.'}`} on={agent.autonomous} disabled={!mine || busy || (!top && !agent.autonomous)} onChange={(on) => save.mutate({ autonomous: on })} />
        <Switch label="On duty" hint={`Switching this off stops its work now.${top ? '' : ' A super admin can switch it back on.'}`} on={agent.enabled} disabled={!mine || busy || (!top && !agent.enabled)} onChange={(on) => save.mutate({ enabled: on })} />
      </div>
      <ErrorNote error={save.error ?? owner.error} fallback="That was not saved." />
    </div>
  );
}

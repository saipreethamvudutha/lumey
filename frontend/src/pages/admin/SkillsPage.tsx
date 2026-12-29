import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Copy, Plus, Trash2 } from 'lucide-react';
import { listSkillVersions, type AgentSkill, type SkillInput } from '@/api/agentSkills';
import { getCrew } from '@/api/crew';
import { Lumey } from '@/components/crew/Lumey';
import { SkillSuggestions } from '@/components/crew/SkillSuggestions';
import { ErrorNote, TOOL_LABEL, ago } from '@/components/crew/parts';
import { ModelPicker } from '@/components/oversight/parts';
import { Button, Field, Input, Textarea, useConfirm } from '@/components/ui';
import { useAgentSkills, useCreateSkill, useDeleteSkill, useUpdateSkill } from '@/hooks/useAgentSkills';
import { useAuthStore } from '@/stores/authStore';
import { cn } from '@/lib/cn';

type Draft = { name: string; description: string; persona: string; tools: string[] | null; model: string | null; enabled: boolean };
const EMPTY: Draft = { name: '', description: '', persona: '', tools: null, model: null, enabled: true };
const draftOf = (s: AgentSkill): Draft => ({ name: s.name, description: s.description ?? '', persona: s.persona, tools: s.allowedTools, model: s.model, enabled: s.enabled });
const input = (d: Draft): SkillInput => ({ name: d.name.trim(), description: d.description.trim() || null, persona: d.persona.trim(), allowedTools: d.tools, model: d.model, enabled: d.enabled });

/** Skills people write once and give to agents or cards. */
export function SkillsPage() {
  const me = useAuthStore((s) => s.user);
  const top = me?.role === 'SUPER_ADMIN';
  const { data: skills, error } = useAgentSkills();
  const { data: crew } = useQuery({ queryKey: ['crew'], queryFn: getCrew });
  const [create, update, remove] = [useCreateSkill(), useUpdateSkill(), useDeleteSkill()];
  const confirm = useConfirm();
  const [id, setId] = useState<string | null>(null);
  const [d, setD] = useState<Draft>(EMPTY);
  const selected = skills?.find((s) => s.id === id) ?? null;
  const mayEdit = !selected || top || selected.createdBy?.id === me?.id;
  const { data: versions } = useQuery({ queryKey: ['agent-skills', id, 'versions', selected?.version], queryFn: () => listSkillVersions(id!), enabled: !!id });
  const clear = () => { create.reset(); update.reset(); remove.reset(); };
  const open = (s: AgentSkill | null) => { clear(); setId(s?.id ?? null); setD(s ? draftOf(s) : EMPTY); };
  const copy = () => { clear(); setId(null); setD({ ...d, name: `${d.name} (copy)`, model: top ? d.model : null }); };
  const save = () => { clear(); if (id) update.mutate({ id, input: input(d) }); else create.mutate(input(d), { onSuccess: (s) => setId(s.id) }); };

  return (
    <div className="mx-auto max-w-6xl space-y-5 px-4 py-6">
      <header className="flex flex-wrap items-center gap-3"><div><h1 className="text-2xl font-semibold text-content">Skills</h1><p className="text-sm text-content-secondary">Teach agents how you work. Write a skill once, then give it to an agent or choose it on a card.</p></div><Button className="ml-auto" size="sm" leadingIcon={<Plus size={14} />} onClick={() => open(null)}>New skill</Button></header>
      <ErrorNote error={error} fallback="Could not load the skills." />
      <SkillSuggestions skills={skills?.filter((s) => top || s.createdBy?.id === me?.id) ?? []} />
      <div className="grid gap-5 md:grid-cols-[300px_1fr]">
        <ul className="space-y-1.5" aria-label="All skills">
          {skills?.map((s) => (
            <li key={s.id}><button type="button" aria-current={id === s.id} onClick={() => open(s)} className={cn('w-full rounded-lg border px-3 py-2 text-left', id === s.id ? 'border-accent bg-accent-soft' : 'border-line bg-surface hover:bg-surface-muted')}>
              <span className="flex items-center gap-2 text-sm font-medium text-content"><span className="min-w-0 flex-1 truncate">{s.name}</span>{!s.enabled && <span className="text-xs font-normal text-content-secondary">Off</span>}</span>
              <span className="mt-0.5 flex items-center gap-1 text-xs text-content-secondary">{s.createdBy?.name ?? 'Lumey'} · version {s.version}<span className="ml-auto flex">{s.agents.slice(0, 5).map(({ agent }) => <Lumey key={agent.id} character={agent.agentProfile?.character ?? 'byte'} color={agent.agentProfile?.color ?? '#64748b'} name={agent.name} size={22} decorative />)}</span></span>
            </button></li>
          ))}
          {skills?.length === 0 && <li className="rounded-lg border border-dashed border-line px-3 py-6 text-center text-sm text-content-secondary">No skills yet. Write the first one.</li>}
        </ul>
        <form className="space-y-4 rounded-xl border border-line bg-surface p-4" onSubmit={(e) => { e.preventDefault(); save(); }}>
          <div className="flex items-center gap-2"><h2 className="flex-1 font-semibold text-content">{selected ? selected.name : 'New skill'}</h2>
            {selected && <Button type="button" size="sm" variant="ghost" leadingIcon={<Copy size={13} />} onClick={copy}>Make a copy</Button>}
            {selected && mayEdit && <Button type="button" size="sm" variant="ghost" leadingIcon={<Trash2 size={13} />} onClick={async () => { if (await confirm({ title: `Delete ${selected.name}?`, body: selected.agents.length ? `${selected.agents.map((a) => a.agent.name).join(', ')} will work without it. This cannot be undone.` : 'This cannot be undone.', confirmLabel: 'Delete', tone: 'danger' })) { clear(); remove.mutate(selected.id, { onSuccess: () => open(null) }); } }}>Delete</Button>}</div>
          {!mayEdit && <p className="rounded-lg bg-surface-muted px-3 py-2 text-sm text-content-secondary">{selected?.createdBy?.name ?? 'Someone else'} made this skill. Make a copy to change it.</p>}
          <fieldset disabled={!mayEdit} className="space-y-4">
            <Field label="Name" required><Input value={d.name} maxLength={80} onChange={(e) => setD({ ...d, name: e.target.value })} placeholder="Careful with the database" /></Field>
            <Field label="What it is for"><Input value={d.description} maxLength={300} onChange={(e) => setD({ ...d, description: e.target.value })} /></Field>
            <Field label="What the agent should know and do" required hint={`${d.persona.length.toLocaleString()} characters. Short and concrete works best, above all with small models.`}><Textarea rows={8} value={d.persona} onChange={(e) => setD({ ...d, persona: e.target.value })} placeholder="Every schema change needs a migration. Name it after what it does. Never edit an old one." /></Field>
            <details className="rounded-lg border border-line px-3 py-2" open={!!d.tools || !!d.model}><summary className="cursor-pointer text-sm font-medium text-content">When a card asks for this skill</summary>
              <div className="mt-3 space-y-3">
                <label className="flex items-center gap-2 text-sm text-content"><input type="checkbox" className="accent-accent" checked={d.tools !== null} onChange={(e) => setD({ ...d, tools: e.target.checked ? ['read_file', 'list_dir', 'grep', 'ask_human'] : null })} />Limit the agent to these tools</label>
                {d.tools && <div className="grid gap-1.5 sm:grid-cols-2">{[...new Set([...(crew?.tools ?? []), ...d.tools])].map((t) => <label key={t} className="flex items-center gap-2 text-sm text-content-secondary"><input type="checkbox" className="accent-accent" checked={d.tools!.includes(t)} onChange={(e) => setD({ ...d, tools: e.target.checked ? [...d.tools!, t] : d.tools!.filter((x) => x !== t) })} />{TOOL_LABEL[t] ?? t}</label>)}</div>}
                {top && <Field label="Model"><ModelPicker none="The agent's own" value={d.model ? { tier: null, name: d.model } : null} onChange={(m) => setD({ ...d, model: m?.name ?? null })} /></Field>}
                <p className="text-xs text-content-secondary">These two count only on a card with this skill. They can take tools away from an agent, never add any. A paid model chosen here is allowed for every card with this skill.</p>
              </div></details>
            <label className="flex items-center gap-2 text-sm text-content"><input type="checkbox" className="accent-accent" checked={d.enabled} onChange={(e) => setD({ ...d, enabled: e.target.checked })} />In use</label>
          </fieldset>
          <ErrorNote error={create.error ?? update.error ?? remove.error} fallback="That did not work." />
          {mayEdit && <Button type="submit" disabled={!d.name.trim() || !d.persona.trim()} loading={create.isPending || update.isPending}>{selected ? 'Save as a new version' : 'Create skill'}</Button>}
          {!!versions?.length && <details><summary className="cursor-pointer text-sm font-medium text-content">Earlier versions</summary><ul className="mt-2 divide-y divide-line text-sm">{versions.map((v) => <li key={v.id} className="py-2"><p className="text-content">Version {v.version} · {v.changedBy?.name ?? 'Unknown'} · {ago(v.createdAt)}{mayEdit && v.version !== selected?.version && <button type="button" className="ml-2 font-medium text-accent hover:underline" onClick={() => setD({ ...d, name: v.snapshot.name, description: v.snapshot.description ?? '', persona: v.snapshot.persona, tools: v.snapshot.allowedTools })}>Bring back</button>}</p><p className="mt-0.5 line-clamp-2 whitespace-pre-wrap text-content-secondary">{v.snapshot.persona}</p></li>)}</ul></details>}
        </form>
      </div>
    </div>
  );
}

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { GraduationCap } from 'lucide-react';
import { approveSkillSuggestion, dismissSkillSuggestion, listSkillSuggestions, type AgentSkill, type SkillSuggestion } from '@/api/agentSkills';
import { Button, Field, Input, Select, Textarea } from '@/components/ui';
import { Lumey } from './Lumey';
import { ago, ErrorNote } from './parts';

const SOURCE: Record<string, string> = { changes_requested: 'asked for a change', line_comment: 'commented on a line', handed_back: 'handed work back', refused: 'refused an action' };

function Suggestion({ s, skills }: { s: SkillSuggestion; skills: AgentSkill[] }) {
  const qc = useQueryClient();
  const [name, setName] = useState(s.name);
  const [persona, setPersona] = useState(s.persona);
  const [into, setInto] = useState('');
  const done = { onSuccess: () => { for (const k of ['skill-suggestions', 'agent-skills', 'crew']) void qc.invalidateQueries({ queryKey: [k] }); } };
  const approve = useMutation({ mutationFn: () => approveSkillSuggestion(s.id, { name: name.trim(), persona: persona.trim(), ...(into ? { addToSkillId: into } : {}) }), ...done });
  const dismiss = useMutation({ mutationFn: () => dismissSkillSuggestion(s.id), ...done });
  return (
    <li className="space-y-3 rounded-xl border border-line bg-surface p-4">
      <div className="flex items-center gap-3"><Lumey character={s.agent.character ?? 'byte'} color={s.agent.color ?? '#64748b'} name={s.agent.name} size={40} decorative /><p className="text-sm text-content"><span className="font-semibold">{s.agent.name} could learn this.</span> <span className="text-content-secondary">Drafted {ago(s.createdAt)} from what people corrected.</span></p></div>
      <ul className="space-y-1 border-l-2 border-line pl-3 text-sm text-content-secondary">{s.corrections.map((c) => <li key={c.id} className="break-words">{c.text === null ? 'Said in a project you are not on.' : <><span className="text-content">{c.author}</span> {SOURCE[c.source] ?? 'said'}: “{c.text}”{c.link && <> <Link className="text-accent hover:underline" to={c.link}>Open</Link></>}</>}</li>)}</ul>
      {s.fromPrivateWork && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-content dark:bg-amber-500/10">This came from private work. A skill goes along on every task of {s.agent.name}, also to hosted models. Take out anything that should not leave.</p>}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Save as"><Select value={into} onChange={(e) => setInto(e.target.value)}><option value="">A new skill</option>{skills.map((k) => <option key={k.id} value={k.id}>Another rule in {k.name}</option>)}</Select></Field>
        {!into && <Field label="Name"><Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} /></Field>}
      </div>
      <Field label="The rule"><Textarea rows={3} value={persona} maxLength={8_000} onChange={(e) => setPersona(e.target.value)} /></Field>
      <ErrorNote error={approve.error ?? dismiss.error} fallback="That did not work." />
      <div className="flex gap-2"><Button size="sm" loading={approve.isPending} disabled={!name.trim() || !persona.trim()} onClick={() => approve.mutate()}>Teach {s.agent.name}</Button><Button size="sm" variant="ghost" loading={dismiss.isPending} onClick={() => dismiss.mutate()}>Not a rule</Button></div>
    </li>
  );
}

/** Skills drafted from corrections. Nothing here counts until somebody says yes. */
export function SkillSuggestions({ skills }: { /** Those this person may change. */ skills: AgentSkill[] }) {
  const { data } = useQuery({ queryKey: ['skill-suggestions'], queryFn: listSkillSuggestions });
  if (!data?.length) return null;
  return (
    <section aria-labelledby="learned" className="space-y-3">
      <h2 id="learned" className="flex items-center gap-2 text-base font-semibold text-content"><GraduationCap size={18} className="text-accent" />Learned from your corrections</h2>
      <ul className="space-y-3">{data.map((s) => <Suggestion key={s.id} s={s} skills={skills} />)}</ul>
    </section>
  );
}

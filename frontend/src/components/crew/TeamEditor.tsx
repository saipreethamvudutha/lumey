import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Crown, Trash2 } from 'lucide-react';
import { deleteTeam, saveTeam, type Agent, type AgentTeam } from '@/api/crew';
import { Button, Field, Input, Modal } from '@/components/ui';
import { cn } from '@/lib/cn';
import { Lumey } from './Lumey';
import { ErrorNote } from './parts';

export function TeamEditor({ team, agents, onClose }: { team: AgentTeam | null; agents: Agent[]; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(team?.name ?? '');
  const [members, setMembers] = useState<string[]>(team?.members.map((m) => m.agentId) ?? []);
  const [chosenLead, setLead] = useState(team?.members.find((m) => m.isLead)?.agentId ?? '');
  // Without a choice, a coordinator leads if there is one.
  const lead = members.includes(chosenLead) ? chosenLead : members.find((id) => agents.find((a) => a.id === id)?.specialty === 'COORDINATION') ?? members[0] ?? '';
  const done = () => { void qc.invalidateQueries({ queryKey: ['crew'] }); onClose(); };
  const save = useMutation({ mutationFn: () => saveTeam(team?.id ?? null, { name: name.trim(), description: team?.description, memberIds: members, leadId: lead }), onSuccess: done });
  const remove = useMutation({ mutationFn: () => deleteTeam(team!.id), onSuccess: done });
  const chosen = agents.filter((a) => members.includes(a.id));
  const canWrite = chosen.some((a) => !a.allowedTools || a.allowedTools.some((t) => t === 'write_file' || t === 'edit_file'));

  return (
    <Modal open onClose={onClose} size="lg" title={team ? 'Edit team' : 'New team'} footer={<>
      {team && <Button variant="ghost" leadingIcon={<Trash2 size={14} />} loading={remove.isPending} onClick={() => remove.mutate()}>Delete team</Button>}
      <Button variant="secondary" onClick={onClose}>Cancel</Button><Button disabled={!name.trim() || !members.length} loading={save.isPending} onClick={() => save.mutate()}>Save team</Button></>}>
      <div className="space-y-4">
        <Field label="Team name" required><Input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} /></Field>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {agents.filter((a) => a.enabled || members.includes(a.id)).map((a) => {
            const on = members.includes(a.id);
            return (
              <div key={a.id} className={cn('relative rounded-xl border p-2 text-center', on ? 'border-accent bg-accent-soft' : 'border-line')}>
                <button type="button" aria-pressed={on} aria-label={`${a.name}, ${a.title}`} className="flex w-full flex-col items-center" onClick={() => setMembers((m) => (on ? m.filter((x) => x !== a.id) : [...m, a.id]))}>
                  <Lumey character={a.character} color={a.color} name={a.name} size={68} decorative /><span className="text-sm font-semibold text-content">{a.name}</span><span className="line-clamp-1 text-xs text-content-secondary">{a.title}</span>
                </button>
                {on && <button type="button" aria-pressed={lead === a.id} onClick={() => setLead(a.id)} className={cn('mt-1 inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium', lead === a.id ? 'bg-accent text-white' : 'text-content-secondary hover:bg-surface-muted')}><Crown size={12} />{lead === a.id ? 'Leads' : 'Make lead'}</button>}
              </div>
            );
          })}
        </div>
        {members.length > 0 && !canWrite && <p className="text-sm text-amber-700 dark:text-amber-400">Nobody here may change files, so this team cannot build anything yet.</p>}
        <ErrorNote error={save.error ?? remove.error} fallback="Could not save this team." />
      </div>
    </Modal>
  );
}

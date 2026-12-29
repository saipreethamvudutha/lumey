import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Rocket } from 'lucide-react';
import { startMission, type AgentTeam } from '@/api/crew';
import { useCreateProject, useProjects } from '@/hooks/useProjects';
import { usePermission } from '@/hooks/usePermission';
import { Button, Input, Select, Textarea } from '@/components/ui';
import type { ModelRef } from '@/api/oversight';
import { ModelPicker, ModelRuleNote } from '@/components/oversight/parts';
import { ErrorNote } from './parts';

const NEW = 'new';

/** Give a team a goal. */
export function MissionComposer({ teams, teamId, setTeamId }: { teams: AgentTeam[]; teamId: string; setTeamId: (id: string) => void }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const canCreate = usePermission('project.create');
  const { data } = useProjects();
  const projects = (data ?? []) as { id: string; name: string }[];
  const [goal, setGoal] = useState('');
  const [picked, setPicked] = useState('');
  const [name, setName] = useState('');
  const [model, setModel] = useState<ModelRef | null>(null);
  const [approvePlan, setApprovePlan] = useState(false);
  const project = picked || projects[0]?.id || (canCreate ? NEW : '');
  const team = teams.some((t) => t.id === teamId) ? teamId : teams[0]?.id ?? '';
  const create = useCreateProject();

  const start = useMutation({
    mutationFn: async () => {
      let projectId = project;
      if (projectId === NEW) {
        projectId = ((await create.mutateAsync({ name: name.trim(), category: 'PLATFORM', phase: 'DEVELOPMENT' })) as { id: string }).id;
        setPicked(projectId); // if the next call fails, trying again must not make a second project
      }
      return startMission({ projectId, goal: goal.trim(), teamId: team, approvePlan, ...(model ? { model } : {}) });
    },
    onSuccess: ({ id }) => { void qc.invalidateQueries({ queryKey: ['missions'] }); navigate(`/missions/${id}`); },
  });
  const ready = goal.trim().length >= 5 && !!team && !!project && (project !== NEW || !!name.trim());

  return (
    <form className="rounded-xl border border-line bg-surface p-4" onSubmit={(e) => { e.preventDefault(); if (ready) start.mutate(); }}>
      <label htmlFor="goal" className="text-base font-semibold text-content">What should the team do?</label>
      <Textarea id="goal" rows={3} maxLength={8000} className="mt-2" value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="Add a function that turns prices into text, with tests." />
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Select aria-label="Project" className="!w-auto min-w-[180px]" value={project} onChange={(e) => setPicked(e.target.value)}>
          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          {canCreate && <option value={NEW}>New project…</option>}
        </Select>
        {project === NEW && <Input aria-label="Name of the new project" placeholder="Name of the new project" className="!w-56" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />}
        <Select aria-label="Team" className="!w-auto min-w-[160px]" value={team} onChange={(e) => setTeamId(e.target.value)}>{teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</Select>
        <ModelPicker label="Model for this mission" none="Each agent's own model" className="!w-auto max-w-[220px]" value={model} onChange={setModel} />
        <label className="flex items-center gap-2 text-sm text-content-secondary"><input type="checkbox" className="accent-accent" checked={approvePlan} onChange={(e) => setApprovePlan(e.target.checked)} />Show me the plan first</label>
        <Button type="submit" className="ml-auto" leadingIcon={<Rocket size={15} />} disabled={!ready} loading={start.isPending}>Start</Button>
      </div>
      <ModelRuleNote value={model} projectId={project && project !== NEW ? project : undefined} agentIds={teams.find((t) => t.id === team)?.members.map((m) => m.agentId)} />
      <div className="mt-2"><ErrorNote error={start.error} fallback="Could not start the mission." /></div>
    </form>
  );
}

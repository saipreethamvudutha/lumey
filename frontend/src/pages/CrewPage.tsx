import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, Plus } from 'lucide-react';
import { listMissions, type Agent, type AgentTeam } from '@/api/crew';
import { listModelProviders } from '@/api/models';
import { AgentEditor } from '@/components/crew/AgentEditor';
import { AgentPanel } from '@/components/crew/AgentPanel';
import { LocalModelSetup } from '@/components/crew/LocalModelSetup';
import { MissionComposer } from '@/components/crew/MissionComposer';
import { AwayBanner } from '@/components/oversight/AwayBanner';
import { TeamEditor } from '@/components/crew/TeamEditor';
import { AgentFigure, DisplaySwitch, ErrorNote, MissionBadge, ago, useCrew } from '@/components/crew/parts';
import { Lumey } from '@/components/crew/Lumey';
import { Button } from '@/components/ui';
import { usePermission } from '@/hooks/usePermission';
import { useAuthStore } from '@/stores/authStore';

/** The workspace: who is on the team, what they are doing, and what you can give them to do. */
export function CrewPage() {
  const { data: crew, error } = useCrew();
  const isTop = useAuthStore((s) => s.user?.role === 'SUPER_ADMIN');
  const canRun = usePermission('run.control');
  const canSeeModels = usePermission('analytics.view_portfolio');
  const { data: missions } = useQuery({ queryKey: ['missions'], queryFn: listMissions, refetchInterval: 4_000 });
  const { data: providers } = useQuery({ queryKey: ['model-providers'], queryFn: listModelProviders, enabled: canSeeModels });
  const [open, setOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState<Agent | 'new' | null>(null);
  const [team, setTeam] = useState<AgentTeam | 'new' | null>(null);
  const [teamId, setTeamId] = useState('');

  if (error) return <div className="p-6"><ErrorNote error={error} fallback="Could not load the team." /></div>;
  if (!crew) return <div className="mx-auto max-w-6xl p-6"><div className="h-72 animate-pulse rounded-xl bg-surface-muted motion-reduce:animate-none" /></div>;

  const noModel = providers !== undefined && !providers.some((p) => p.configured);
  const talking = crew.agents.some((a) => a.activity.state !== 'idle' && a.activity.state !== 'sleeping');
  const opened = crew.agents.find((a) => a.id === open);
  const byId = new Map(crew.agents.map((a) => [a.id, a]));
  const assign = (agent: Agent) => {
    const found = crew.teams.find((t) => t.members.some((m) => m.agentId === agent.id));
    setOpen(null);
    if (!found) return setTeam('new');
    setTeamId(found.id);
    document.getElementById('goal')?.focus();
  };

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6 px-4 py-6">
      <header className="flex flex-wrap items-center gap-3">
        <div><h1 className="text-2xl font-semibold text-content">Your team</h1><p className="text-sm text-content-secondary">What you see here is what each agent is really doing.</p></div>
        <div className="ml-auto flex flex-wrap items-center gap-2"><DisplaySwitch />{isTop && <Button size="sm" variant="secondary" leadingIcon={<Plus size={14} />} onClick={() => setEditing('new')}>New agent</Button>}</div>
      </header>

      {noModel && (
        <section className="space-y-3" aria-label="Getting started">
          <div className="flex items-center gap-4 rounded-xl border border-accent bg-accent-soft p-4">
            <Lumey character="bloop" color="#5b8def" name="Bloop" size={92} decorative />
            <div className="text-sm text-content"><p className="text-base font-semibold">Welcome. Your team needs a model to think with.</p><p className="mt-1 text-content-secondary">Choose one below. It runs on your own computer, costs nothing to use, and your code stays with you. Then give the team its first goal.</p></div>
          </div>
          <LocalModelSetup />
        </section>
      )}

      <AwayBanner />

      <section aria-label="Agents" className="rounded-xl border border-line bg-surface p-3"><div className="flex flex-wrap justify-center gap-x-3 gap-y-2">{crew.agents.map((a) => <AgentFigure key={a.id} agent={a} room={talking} onOpen={() => setOpen(a.id)} />)}</div></section>

      {canRun && !noModel && <MissionComposer teams={crew.teams} teamId={teamId} setTeamId={setTeamId} />}

      <div className="grid gap-6 lg:grid-cols-[1.6fr_1fr]">
        <section aria-labelledby="missions">
          <h2 id="missions" className="mb-2 text-base font-semibold text-content">Missions</h2>
          {missions?.length ? (
            <ul className="divide-y divide-line rounded-xl border border-line bg-surface">{missions.map((m) => {
              const work = m.steps.filter((s) => s.status !== 'SKIPPED');
              return (
                <li key={m.id}><Link to={`/missions/${m.id}`} className="block px-4 py-3 hover:bg-surface-muted">
                  <span className="flex items-start gap-3"><span className="line-clamp-2 min-w-0 flex-1 text-sm font-medium text-content">{m.goal}</span><MissionBadge status={m.status} /></span>
                  <span className="mt-1 flex items-center gap-2 text-xs text-content-secondary"><span>{m.project.name}</span><span>·</span><span>{work.filter((s) => s.status === 'DONE').length} of {work.length} steps done</span><span>·</span><span>{ago(m.createdAt)}</span></span>
                </Link></li>);
            })}</ul>
          ) : <p className="rounded-xl border border-dashed border-line p-5 text-sm text-content-secondary">{missions ? 'No missions yet. Give the team a goal to start one.' : 'Loading…'}</p>}
        </section>
        <section aria-labelledby="teams">
          <div className="mb-2 flex items-center"><h2 id="teams" className="text-base font-semibold text-content">Teams</h2>{canRun && <Button className="ml-auto" size="sm" variant="ghost" leadingIcon={<Plus size={14} />} onClick={() => setTeam('new')}>New team</Button>}</div>
          <ul className="space-y-2">{crew.teams.map((t) => (
            <li key={t.id}><button type="button" disabled={!canRun} onClick={() => setTeam(t)} className="w-full rounded-xl border border-line bg-surface p-3 text-left enabled:hover:border-line-strong">
              <span className="flex items-center text-sm font-medium text-content">{t.name}{t.id === (teamId || crew.teams[0]?.id) && canRun && !noModel && <CheckCircle2 size={14} className="ml-auto text-accent" aria-label="Chosen for the next mission" />}</span>
              <span className="mt-1.5 flex flex-wrap gap-1">{t.members.map((m) => { const a = byId.get(m.agentId); return a && <Lumey key={m.agentId} character={a.character} color={a.color} name={a.name} size={38} />; })}</span>
            </button></li>))}</ul>
        </section>
      </div>

      {opened && !editing && <AgentPanel agent={opened} canEdit={isTop} onEdit={() => setEditing(opened)} onAssign={() => assign(opened)} onClose={() => setOpen(null)} />}
      {editing && <AgentEditor agent={editing === 'new' ? null : editing} crew={crew} onClose={() => { setEditing(null); setOpen(null); }} />}
      {team && <TeamEditor team={team === 'new' ? null : team} agents={crew.agents} onClose={() => setTeam(null)} />}
    </div>
  );
}

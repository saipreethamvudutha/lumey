import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { getOversight } from '@/api/oversight';
import { AgentPanel } from '@/components/crew/AgentPanel';
import { AgentFigure, DisplaySwitch, ErrorNote, MissionBadge } from '@/components/crew/parts';
import { AgentInsights } from '@/components/oversight/AgentInsights';
import { AwayBanner } from '@/components/oversight/AwayBanner';
import { MoveList, Nothing, Section, WaitingList } from '@/components/oversight/parts';

/** One person's agents: what they do now, what they need, what they moved and how well it goes. */
export function MyAgentsPage() {
  const navigate = useNavigate();
  const { data, error } = useQuery({ queryKey: ['oversight'], queryFn: getOversight, refetchInterval: (q) => (q.state.data?.agents.some((a) => !['idle', 'sleeping'].includes(a.activity.state)) ? 2_000 : 8_000) });
  const [open, setOpen] = useState<string | null>(null);
  const opened = data?.agents.find((a) => a.id === open);
  return (
    <div className="mx-auto w-full max-w-6xl space-y-6 px-4 py-6">
      <header className="flex flex-wrap items-center gap-3"><div><h1 className="text-2xl font-semibold text-content">My agents</h1><p className="text-sm text-content-secondary">You oversee these. Click one to change its model, its skills or what it may do.</p></div><div className="ml-auto"><DisplaySwitch /></div></header>
      <ErrorNote error={error} fallback="Could not load your agents." />
      <AwayBanner />
      {data && (data.agents.length ? <>
        <section aria-label="Agents" className="flex flex-wrap justify-center gap-x-3 gap-y-2 rounded-xl border border-line bg-surface p-3">{data.agents.map((a) => <AgentFigure key={a.id} agent={a} onOpen={() => setOpen(a.id)} />)}</section>
        {(data.waiting.length > 0 || !data.missions.length) && <Section title="Waiting for you">{data.waiting.length ? <WaitingList items={data.waiting} /> : <Nothing>Nothing. They can go on without you.</Nothing>}</Section>}
      </> : <Nothing>You do not oversee an agent yet. A super admin can give you one: open the agent under <Link className="font-medium text-accent hover:underline" to="/crew">Your team</Link> and choose who oversees it.</Nothing>)}
      {!!data?.missions.length && <Section title="Missions that need a decision"><ul className="divide-y divide-line rounded-xl border border-line bg-surface">{data.missions.map((m) => <li key={m.id}><Link to={`/missions/${m.id}`} className="flex items-start gap-3 px-4 py-3 text-sm hover:bg-surface-muted"><span className="line-clamp-2 min-w-0 flex-1 font-medium text-content">{m.goal}</span><MissionBadge status={m.status} /></Link></li>)}</ul></Section>}
      {!!data?.agents.length && <>
        <Section title="Cards they moved" aside={<Link to="/moves" className="text-sm font-medium text-accent hover:underline">Whole board log</Link>}>{data.moves.length ? <div className="rounded-xl border border-line bg-surface px-4"><MoveList moves={data.moves} /></div> : <Nothing>No moves yet.</Nothing>}</Section>
        <AgentInsights days={7} only={data.agents.map((a) => a.id)} />
      </>}
      {opened && <AgentPanel agent={opened} canEdit={false} onEdit={() => undefined} onAssign={() => navigate('/crew')} onClose={() => setOpen(null)} />}
    </div>
  );
}

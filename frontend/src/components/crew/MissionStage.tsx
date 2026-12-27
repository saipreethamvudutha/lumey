import { useMemo } from 'react';
import type { Agent, Mission } from '@/api/crew';
import { AgentFigure } from './parts';

interface Place { x: number; y: number }

/** Lead at the top, everyone else in a row below. In percent, so lines and figures agree at any width. */
export function placesFor(ids: readonly string[], lead: string): Map<string, Place> {
  const others = ids.filter((i) => i !== lead);
  const places = new Map<string, Place>([[lead, { x: 50, y: 24 }]]);
  others.forEach((id, i) => places.set(id, { x: ((i + 0.5) / others.length) * 100, y: 76 }));
  return places;
}

/** Who is passing something to whom right now. Every line is a run that is live at this moment. */
export function linksFor(mission: Pick<Mission, 'steps' | 'status'>, lead: string): { from: string; to: string }[] {
  const links = new Map<string, { from: string; to: string }>();
  const add = (from: string, to: string) => { if (from !== to) links.set(`${from}>${to}`, { from, to }); };
  for (const s of mission.steps) {
    if (s.status !== 'RUNNING' || s.runs[0]?.status !== 'RUNNING' || s.kind === 'PLAN') continue;
    add(lead, s.agentId);
    for (const key of s.dependsOn) { const from = mission.steps.find((x) => x.key === key); if (from) add(from.agentId, s.agentId); }
  }
  return [...links.values()];
}

/** An agent as this mission sees it. Work it does for another mission is named as such, never shown as progress here. */
export function hereIn(missionId: string, agent: Agent): Agent {
  const { state, missionId: at } = agent.activity;
  if (state === 'idle' || state === 'sleeping' || at === missionId) return agent;
  const over = state === 'completed' || state === 'failed' || state === 'blocked';
  return { ...agent, activity: { state: 'idle', headline: over ? 'Ready' : 'Busy with other work', since: null, with: [] } };
}

export function MissionStage({ mission, agents: everyone, onOpen }: { mission: Mission; agents: Agent[]; onOpen: (id: string) => void }) {
  const agents = everyone.map((a) => hereIn(mission.id, a));
  const lead = mission.crew.find((c) => c.isLead)?.agentId ?? mission.crew[0].agentId;
  const places = useMemo(() => placesFor(mission.crew.map((c) => c.agentId), lead), [mission.crew, lead]);
  const colour = (id: string) => agents.find((a) => a.id === id)?.color ?? '#8391a7';
  return (
    <section aria-label="The team at work" className="rounded-xl border border-line bg-surface">
      {/* Wide screens: a floor with lines between people. Narrow ones: the same people in rows. */}
      <div className="relative hidden h-[430px] md:block">
        <svg aria-hidden className="absolute inset-0 h-full w-full" viewBox="0 0 100 100" preserveAspectRatio="none">
          {linksFor(mission, lead).map(({ from, to }) => {
            const [a, b] = [places.get(from), places.get(to)];
            if (!a || !b) return null;
            const lift = a.y === b.y ? 24 : 0;
            return <path key={from + to} className="lm-wire" vectorEffect="non-scaling-stroke" d={`M${a.x} ${a.y}Q${(a.x + b.x) / 2} ${(a.y + b.y) / 2 - lift} ${b.x} ${b.y}`} fill="none" stroke={colour(from)} strokeWidth="3.500" />;
          })}
        </svg>
        {mission.crew.map((c) => { const a = agents.find((x) => x.id === c.agentId); const p = places.get(c.agentId)!; return a && <div key={a.id} className="absolute -translate-x-1/2 -translate-y-1/2" style={{ left: `${p.x}%`, top: `${p.y}%` }}><AgentFigure agent={a} size={96} onOpen={() => onOpen(a.id)} /></div>; })}
      </div>
      <div className="flex flex-wrap justify-center gap-1 p-2 md:hidden">{mission.crew.map((c) => { const a = agents.find((x) => x.id === c.agentId); return a && <AgentFigure key={a.id} agent={a} size={80} onOpen={() => onOpen(a.id)} />; })}</div>
    </section>
  );
}

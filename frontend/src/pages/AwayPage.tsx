import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, FileText, GitCommitHorizontal, GitPullRequest } from 'lucide-react';
import { Link } from 'react-router-dom';
import { getDigest, markSeen, type Digest, type DigestRun } from '@/api/oversight';
import { Lumey } from '@/components/crew/Lumey';
import { ErrorNote, MissionBadge, ago } from '@/components/crew/parts';
import { MoveList, Nothing, RunBadge, Section, WaitingList, compact, lasted, plural } from '@/components/oversight/parts';
import { Button, Select } from '@/components/ui';

const HOURS: Record<string, number> = { '12 hours': 12, '24 hours': 24, '3 days': 72, '7 days': 168 };

/** Everything the agents did since this person last looked. Only what was recorded; nothing is guessed. */
export function AwayPage() {
  const qc = useQueryClient();
  const [scope, setScope] = useState<'mine' | 'all'>('all');
  const [range, setRange] = useState('');
  // Fixed when picked, so the page does not slide under the reader.
  const [since, setSince] = useState<string | null>(null);
  const { data: d, error } = useQuery({ queryKey: ['digest', scope, since], queryFn: () => getDigest(scope, since ?? undefined) });
  const seen = useMutation({ mutationFn: (until: string) => markSeen(until), onSuccess: () => { setRange(''); setSince(null); void qc.invalidateQueries({ queryKey: ['digest'] }); } });
  const pick = (r: string) => { setRange(r); setSince(r ? new Date(Date.now() - HOURS[r] * 3_600_000).toISOString() : null); };
  return (
    <div className="mx-auto w-full max-w-4xl space-y-6 px-4 py-6">
      <header className="flex flex-wrap items-end gap-3">
        <div><h1 className="text-2xl font-semibold text-content">While you were away</h1>
          <p className="text-sm text-content-secondary">{d ? `What your agents did since ${new Date(d.since).toLocaleString(undefined, { weekday: 'long', hour: 'numeric', minute: '2-digit', day: 'numeric', month: 'short' })}.` : 'Reading the record…'}</p></div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Select aria-label="Whose agents" className="!w-auto" value={scope} onChange={(e) => setScope(e.target.value as 'mine' | 'all')}><option value="all">All agents</option><option value="mine">Agents I oversee</option></Select>
          <Select aria-label="How far back" className="!w-auto" value={range} onChange={(e) => pick(e.target.value)}><option value="">Since I last looked</option>{Object.keys(HOURS).map((h) => <option key={h} value={h}>Last {h}</option>)}</Select>
          <Button size="sm" leadingIcon={<Check size={14} />} disabled={!d} loading={seen.isPending} onClick={() => d && seen.mutate(d.until)}>I have read this</Button>
        </div>
      </header>
      <ErrorNote error={error ?? seen.error} fallback="Could not load this." />
      {d && <Report d={d} />}
    </div>
  );
}

export function Report({ d }: { d: Digest }) {
  const t = d.totals;
  if (!t.runs && !t.moves && !t.waiting && !d.missions.length) return <Nothing>A quiet time. No agent worked, and nothing waits for you.</Nothing>;
  const facts: [number | string, string][] = [[t.delivered, 'finished'], [t.failed, 'failed'], [t.stillGoing, 'still going'], [t.moves, t.moves === 1 ? 'card move' : 'card moves'], [t.files, t.files === 1 ? 'file changed' : 'files changed'], [compact(t.tokens), 'tokens used']];
  return (
    <>
      <dl className="grid grid-cols-3 gap-px overflow-hidden rounded-xl border border-line bg-line sm:grid-cols-6">{facts.map(([n, label]) => <div key={label} className="flex flex-col-reverse bg-surface px-3 py-3 text-center"><dt className="text-xs text-content-secondary">{label}</dt><dd className="text-xl font-semibold text-content">{n}</dd></div>)}</dl>
      {d.capped && <p className="text-sm text-content-secondary">There was more than fits here. This shows the newest part; pick a shorter time to see it all.</p>}
      {d.waiting.length > 0 && <Section title="Waiting for a person"><WaitingList items={d.waiting} /></Section>}
      {d.missions.length > 0 && <Section title="Missions"><ul className="divide-y divide-line rounded-xl border border-line bg-surface">{d.missions.map((m) => (
        <li key={m.id}><Link to={`/missions/${m.id}`} className="block px-4 py-3 text-sm hover:bg-surface-muted"><span className="flex items-start gap-3"><span className="line-clamp-2 min-w-0 flex-1 font-medium text-content">{m.goal}</span><MissionBadge status={m.status} /></span>{(m.status === 'BLOCKED' ? m.blockedReason : m.summary) && <span className="mt-1 line-clamp-2 block text-content-secondary">{m.status === 'BLOCKED' ? m.blockedReason : m.summary}</span>}</Link></li>
      ))}</ul></Section>}
      {d.agents.length > 0 && <Section title="Agent by agent"><div className="space-y-3">{d.agents.map((a) => (
        <article key={a.id} className="rounded-xl border border-line bg-surface p-4">
          <header className="flex items-center gap-3"><Lumey character={a.character} color={a.color} name={a.name} size={48} decorative /><div className="min-w-0"><h3 className="font-semibold text-content">{a.name}</h3><p className="text-sm text-content-secondary">{plural(a.runs, 'run')}: {a.delivered} finished, {a.failed} failed{a.stillGoing ? `, ${a.stillGoing} still going` : ''} · {compact(a.tokens)} tokens</p></div></header>
          <ul className="mt-2 divide-y divide-line">{a.work.map((r) => <Work key={r.id} r={r} />)}</ul>
        </article>
      ))}</div></Section>}
      {d.moves.length > 0 && <Section title="Cards they moved" aside={<Link to="/moves" className="text-sm font-medium text-accent hover:underline">Whole board log</Link>}><div className="rounded-xl border border-line bg-surface px-4"><MoveList moves={d.moves} /></div></Section>}
    </>
  );
}

function Work({ r }: { r: DigestRun }) {
  const seconds = r.startedAt && r.endedAt ? (Date.parse(r.endedAt) - Date.parse(r.startedAt)) / 1000 : null;
  return (
    <li className="py-3 text-sm">
      <div className="flex items-start gap-3"><Link to={r.mission ? `/missions/${r.mission.id}` : `/projects/${r.task.projectId}/tasks/${r.task.id}`} className="min-w-0 flex-1 font-medium text-content hover:text-accent">{r.mission?.step ?? r.task.title}</Link><RunBadge status={r.status} /></div>
      <p className="mt-0.5 text-xs text-content-secondary">{r.task.project.name} · {ago(r.endedAt ?? r.createdAt)}{seconds !== null && ` · took ${lasted(seconds)}`}{r.autonomous && ' · started by itself'}</p>
      {(r.error ?? r.summary) && <p className={`mt-1 line-clamp-4 whitespace-pre-wrap break-words ${r.error ? 'text-rose-600 dark:text-rose-400' : 'text-content-secondary'}`}>{r.error ?? r.summary}</p>}
      {(r.files.length > 0 || r.commits.length > 0 || r.pullRequests.length > 0) && <ul className="mt-1.5 space-y-0.5 text-xs text-content-secondary">
        {r.pullRequests.map((p) => <li key={p.url} className="flex items-center gap-1.5"><GitPullRequest size={12} /><a className="text-accent hover:underline" href={p.url} target="_blank" rel="noreferrer">{p.title}</a></li>)}
        {r.commits.map((c) => <li key={c.sha} className="flex items-center gap-1.5"><GitCommitHorizontal size={12} /><span className="truncate">{c.message.split('\n')[0]}</span></li>)}
        {r.files.length > 0 && <li className="flex items-start gap-1.5"><FileText size={12} className="mt-0.5 shrink-0" /><span className="break-all font-mono">{r.files.slice(0, 8).join(', ')}{r.files.length > 8 && ` and ${r.files.length - 8} more`}</span></li>}
      </ul>}
    </li>
  );
}

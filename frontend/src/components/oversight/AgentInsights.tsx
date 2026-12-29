import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Lightbulb } from 'lucide-react';
import { Link } from 'react-router-dom';
import { getAgentRuns, getInsights, type AgentInsight, type Insights } from '@/api/oversight';
import { Lumey } from '@/components/crew/Lumey';
import { ErrorNote, TOOL_LABEL, ago } from '@/components/crew/parts';
import { Modal } from '@/components/ui';
import { Nothing, RunBadge, Section, compact, lasted, plural } from './parts';

const percent = (r: number | null) => (r === null ? '–' : `${Math.round(r * 100)}%`);
const GOOD = 'bg-[#2a78d6] dark:bg-[#3987e5]';
const BAD = 'bg-[#d03b3b]';

/** Finished and failed runs per day, stacked. The table under it holds the same numbers. */
function Daily({ days }: { days: Insights['daily'] }) {
  const [at, setAt] = useState<number | null>(null);
  const top = Math.max(1, ...days.map((d) => d.delivered + d.failed));
  const shown = at === null ? null : days[at];
  const name = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
  return (
    <div className="rounded-xl border border-line bg-surface p-4">
      <div className="mb-3 flex min-h-5 flex-wrap items-center gap-4 text-xs text-content-secondary">
        <span className="inline-flex items-center gap-1.5"><span className={`h-2.5 w-2.5 rounded-sm ${GOOD}`} />Finished</span>
        <span className="inline-flex items-center gap-1.5"><span className={`h-2.5 w-2.5 rounded-sm ${BAD}`} />Failed</span>
        <span className="ml-auto text-content" aria-live="polite">{shown ? `${name(shown.day)}: ${shown.delivered} finished, ${shown.failed} failed, ${compact(shown.tokens)} tokens` : `Most in one day: ${top}`}</span>
      </div>
      <div className="flex h-32 items-stretch gap-[2px] border-b border-line" onMouseLeave={() => setAt(null)}>
        {days.map((d, i) => (
          <button key={d.day} type="button" aria-label={`${name(d.day)}: ${d.delivered} finished, ${d.failed} failed`} onMouseEnter={() => setAt(i)} onFocus={() => setAt(i)} onBlur={() => setAt(null)} className="flex min-w-0 flex-1 cursor-default flex-col items-center justify-end gap-[2px] rounded-t hover:bg-surface-muted">
            {d.failed > 0 && <span className={`w-full max-w-6 rounded-t ${BAD}`} style={{ height: `${(d.failed / top) * 92}%` }} />}
            {d.delivered > 0 && <span className={`w-full max-w-6 ${d.failed ? '' : 'rounded-t'} ${GOOD}`} style={{ height: `${(d.delivered / top) * 92}%` }} />}
          </button>
        ))}
      </div>
      <div className="mt-1 flex justify-between text-xs text-content-secondary"><span>{name(days[0].day)}</span><span>{name(days[days.length - 1].day)}</span></div>
      <details className="mt-2 text-xs text-content-secondary"><summary className="cursor-pointer">As a table</summary>
        <table className="mt-1 w-full tabular-nums"><thead><tr><th className="text-left font-medium">Day</th><th className="text-right font-medium">Finished</th><th className="text-right font-medium">Failed</th><th className="text-right font-medium">Tokens</th></tr></thead>
          <tbody>{days.map((d) => <tr key={d.day}><td>{name(d.day)}</td><td className="text-right">{d.delivered}</td><td className="text-right">{d.failed}</td><td className="text-right">{d.tokens.toLocaleString()}</td></tr>)}</tbody></table>
      </details>
    </div>
  );
}

const Head = ({ children, left }: { children: React.ReactNode; left?: boolean }) => <th scope="col" className={`whitespace-nowrap px-3 py-2 text-xs font-medium text-content-secondary ${left ? 'text-left' : 'text-right'}`}>{children}</th>;
const Cell = ({ children }: { children: React.ReactNode }) => <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{children}</td>;

export function AgentInsights({ days, only }: { days: number; /** Just these agents. */ only?: string[] }) {
  const { data, error } = useQuery({ queryKey: ['agent-insights', days], queryFn: () => getInsights(days), refetchInterval: 30_000 });
  const [open, setOpen] = useState<string | null>(null);
  if (error) return <ErrorNote error={error} fallback="Could not load how the agents are doing." />;
  if (!data) return <div className="h-40 animate-pulse rounded-xl bg-surface-muted motion-reduce:animate-none" />;
  const agents = data.agents.filter((a) => !only || only.includes(a.agentId)).sort((x, y) => y.runs - x.runs);
  const advice = data.advice.filter((a) => !only || (a.agentId && only.includes(a.agentId)));
  const opened = agents.find((a) => a.agentId === open);
  return (
    <div className="space-y-6">
      {data.capped && <p className="text-sm text-content-secondary">There were more runs than this page counts. These numbers cover the newest 5,000.</p>}
      <Section title="What to improve">
        {advice.length ? <ul className="space-y-2">{advice.map((a, i) => (
          <li key={i} className="flex items-start gap-3 rounded-xl border border-line bg-surface px-4 py-3 text-sm"><Lightbulb size={16} className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" /><span><span className="text-content">{a.text}</span><span className="block text-xs text-content-secondary">{a.evidence}</span></span></li>
        ))}</ul> : <Nothing>Nothing stands out{agents.some((a) => a.runs) ? '.' : ' yet. Advice appears once agents have done enough work to judge.'}</Nothing>}
      </Section>
      {!only && <Section title="Runs per day"><Daily days={data.daily} /></Section>}
      <Section title="Each agent">
        <div className="overflow-x-auto rounded-xl border border-line bg-surface">
          <table className="w-full text-sm text-content">
            <thead className="bg-surface-muted"><tr><Head left>Agent</Head><Head>Runs</Head><Head>Finished</Head><Head>By itself</Head><Head>Typical time</Head><Head>Tokens</Head><Head>Tool calls failed</Head><Head>Questions</Head><Head>Cards moved</Head></tr></thead>
            <tbody className="divide-y divide-line">{agents.map((a) => (
              <tr key={a.agentId}>
                <td className="px-3 py-1.5"><button type="button" onClick={() => setOpen(a.agentId)} className="flex items-center gap-2 text-left font-medium hover:text-accent"><Lumey character={a.character} color={a.color} name={a.name} size={30} decorative />{a.name}</button></td>
                <Cell>{a.runs}</Cell><Cell>{percent(a.rate)}</Cell><Cell>{a.autonomous}</Cell><Cell>{lasted(a.medianSeconds)}</Cell><Cell>{compact(a.tokens)}</Cell><Cell>{a.toolCalls ? `${a.toolFailures} of ${a.toolCalls}` : '–'}</Cell><Cell>{a.questions}</Cell><Cell>{a.cardMoves}</Cell>
              </tr>
            ))}</tbody>
          </table>
        </div>
      </Section>
      {!only && data.models.length > 0 && <Section title="Each model">
        <div className="overflow-x-auto rounded-xl border border-line bg-surface">
          <table className="w-full text-sm text-content">
            <thead className="bg-surface-muted"><tr><Head left>Model</Head><Head>Runs</Head><Head>Finished</Head><Head>Tokens a run</Head><Head>Typical time</Head><Head>Reply time</Head><Head>Requests failed</Head><Head>Cost</Head></tr></thead>
            <tbody className="divide-y divide-line">{data.models.map((m) => (
              <tr key={m.model}><td className="break-all px-3 py-2 font-medium">{m.model}</td><Cell>{m.runs}</Cell><Cell>{percent(m.rate)}</Cell><Cell>{m.tokensPerRun === null ? '–' : compact(m.tokensPerRun)}</Cell><Cell>{lasted(m.medianSeconds)}</Cell><Cell>{m.avgLatencyMs === null ? '–' : `${(m.avgLatencyMs / 1000).toFixed(1)} s`}</Cell><Cell>{m.requests ? `${m.requestErrors} of ${m.requests}` : '–'}</Cell><Cell>{m.costUsd ? `$${m.costUsd.toFixed(2)}` : 'None'}</Cell></tr>
            ))}</tbody>
          </table>
        </div>
      </Section>}
      {opened && <InsightPanel agent={opened} days={data.windowDays} onClose={() => setOpen(null)} />}
    </div>
  );
}

function InsightPanel({ agent: a, days, onClose }: { agent: AgentInsight; days: number; onClose: () => void }) {
  const { data: runs, error } = useQuery({ queryKey: ['agent-runs', a.agentId], queryFn: () => getAgentRuns(a.agentId) });
  return (
    <Modal open onClose={onClose} size="lg" title={`How ${a.name} is doing`} subtitle={`Last ${days} days`}>
      <div className="space-y-5 text-sm text-content">
        <ul className="grid gap-x-6 gap-y-1 text-content-secondary sm:grid-cols-2">
          <li>{plural(a.approvals.asked, 'approval')} asked, {a.approvals.rejected} refused</li><li>{plural(a.blocked, 'call')} blocked by its limits</li>
          <li>{plural(a.mission.steps, 'mission step')}, {a.mission.retried} repeated</li><li>{plural(a.mission.reviews, 'review')} given, {a.mission.changesRequested} asked for changes</li>
        </ul>
        {a.tools.length > 0 && <section><h3 className="mb-1 font-medium">Tools</h3><table className="w-full tabular-nums"><tbody className="divide-y divide-line">{a.tools.map((t) => <tr key={t.tool}><td className="py-1.5">{TOOL_LABEL[t.tool] ?? t.tool}</td><td className="text-right text-content-secondary">{plural(t.calls, 'call')}, {t.failed} failed{t.avgMs !== null && `, ${t.avgMs < 1000 ? `${t.avgMs} ms` : `${(t.avgMs / 1000).toFixed(1)} s`} each`}</td></tr>)}</tbody></table></section>}
        <section><h3 className="mb-1 font-medium">Latest runs</h3>
          {runs?.length ? <ul className="divide-y divide-line">{runs.map((r) => (
            <li key={r.id} className="py-2"><details>
              <summary className="flex cursor-pointer items-center gap-3"><span className="min-w-0 flex-1 truncate">{r.missionStep?.title ?? r.task.title}</span><RunBadge status={r.status} /><span className="shrink-0 text-xs text-content-secondary">{ago(r.createdAt)}</span></summary>
              <p className="mt-1 text-xs text-content-secondary">{r.autonomous ? 'Started by itself' : `Asked for by ${r.requestedBy?.name ?? 'someone'}`} · {r.model ?? 'no model'} · {r.totalTokens.toLocaleString()} tokens{r.skillsUsed?.length ? ` · with ${r.skillsUsed.map((s) => `${s.name} (version ${s.version})`).join(', ')}` : ''}</p>
              {r.error && <p className="mt-1 break-words text-rose-600 dark:text-rose-400">{r.error}</p>}
              <ol className="mt-2 space-y-1 border-l border-line pl-3 text-xs">{r.steps.map((s) => <li key={s.id} className={s.ok === false ? 'text-rose-600 dark:text-rose-400' : 'text-content-secondary'}>{s.title}{s.ok === false && ' (failed)'}{s.durationMs !== null && ` · ${s.durationMs} ms`}</li>)}</ol>
              <Link className="mt-1 inline-block text-xs font-medium text-accent hover:underline" to={r.missionStep ? `/missions/${r.missionStep.missionId}` : `/projects/${r.task.projectId}/tasks/${r.task.id}`}>Open the work</Link>
            </details></li>
          ))}</ul> : <p className="text-content-secondary">{runs ? 'No runs yet.' : 'Loading…'}</p>}
          <ErrorNote error={error} fallback="Could not load its runs." />
        </section>
      </div>
    </Modal>
  );
}

import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, Trash2 } from 'lucide-react';
import { getAgent, removeAgent, type Agent } from '@/api/crew';
import { Button, Modal, useConfirm } from '@/components/ui';
import { Lumey } from './Lumey';
import { ErrorNote, StateBadge, TOOL_LABEL, ago } from './parts';

const RESULT = { PENDING: 'Waiting', RUNNING: 'Working', DONE: 'Done', FAILED: 'Failed', SKIPPED: 'Skipped' } as const;

export function AgentPanel({ agent, canEdit, onEdit, onAssign, onClose }: { agent: Agent; canEdit: boolean; onEdit: () => void; onAssign: () => void; onClose: () => void }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const { data, error } = useQuery({ queryKey: ['crew-agent', agent.id], queryFn: () => getAgent(agent.id), refetchInterval: 4_000 });
  const remove = useMutation({ mutationFn: () => removeAgent(agent.id), onSuccess: () => { void qc.invalidateQueries({ queryKey: ['crew'] }); onClose(); } });
  const a = agent.activity;
  return (
    <Modal open onClose={onClose} size="lg" title={agent.name} subtitle={agent.title}
      footer={<>
        {canEdit && <Button variant="ghost" leadingIcon={<Trash2 size={14} />} loading={remove.isPending} onClick={async () => { if (await confirm({ title: `Remove ${agent.name}?`, body: agent.totals.runs ? 'This agent has worked here, so it is switched off and its history stays.' : 'This agent has no history and will be deleted.', confirmLabel: 'Remove', tone: 'danger' })) remove.mutate(); }}>Remove</Button>}
        {canEdit && <Button variant="secondary" leadingIcon={<Pencil size={14} />} onClick={onEdit}>Edit</Button>}
        <Button onClick={onAssign} disabled={!agent.enabled}>Give work</Button>
      </>}>
      <div className="flex flex-col gap-5 sm:flex-row">
        <div className="flex shrink-0 flex-col items-center gap-1"><Lumey character={agent.character} color={agent.color} name={agent.name} state={a.state} size={150} /><StateBadge agent={agent} /></div>
        <div className="min-w-0 flex-1 space-y-4 text-sm">
          <div>
            <p className="font-medium text-content">{a.headline}</p>
            {a.detail && <p className="mt-0.5 whitespace-pre-wrap break-words text-content-secondary">{a.detail}</p>}
            {a.since && <p className="mt-0.5 text-xs text-content-secondary">Since {ago(a.since)}</p>}
            {a.missionId && <Link className="mt-1 inline-block font-medium text-accent hover:underline" to={`/missions/${a.missionId}`}>Open the mission</Link>}
          </div>
          <p className="text-content-secondary">{agent.tagline}</p>
          {agent.skills.length > 0 && <div className="flex flex-wrap gap-1.5">{agent.skills.map((s) => <span key={s} className="rounded-md bg-surface-muted px-2 py-0.5 text-xs text-content-secondary">{s}</span>)}</div>}
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
            <dt className="text-content-secondary">May</dt><dd className="text-content">{agent.allowedTools ? agent.allowedTools.map((t) => TOOL_LABEL[t] ?? t).join(', ') || 'Nothing' : 'Use every tool'}</dd>
            <dt className="text-content-secondary">Model</dt><dd className="break-all text-content">{agent.model ?? 'Same as the workspace'}</dd>
            <dt className="text-content-secondary">So far</dt><dd className="text-content">{agent.totals.runs.toLocaleString()} runs, {agent.totals.tokens.toLocaleString()} tokens</dd>
          </dl>
          <section>
            <h3 className="mb-1.5 font-medium text-content">Recent work</h3>
            {data?.recent.length ? (
              <ul className="divide-y divide-line">{data.recent.map((r) => (
                <li key={r.id} className="flex items-center gap-3 py-1.5"><Link to={`/missions/${r.mission.id}`} className="min-w-0 flex-1 truncate text-content hover:text-accent">{r.title}</Link><span className="shrink-0 text-xs text-content-secondary">{RESULT[r.status]} · {ago(r.endedAt ?? r.createdAt)}</span></li>
              ))}</ul>
            ) : <p className="text-content-secondary">{data ? 'Nothing yet.' : 'Loading…'}</p>}
          </section>
          <ErrorNote error={error ?? remove.error} fallback="Something went wrong." />
        </div>
      </div>
    </Modal>
  );
}

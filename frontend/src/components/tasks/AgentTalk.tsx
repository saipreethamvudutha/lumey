/** People and agents talking on a card: whether a message arrived, and the conversation on a mission. */
import { useState } from 'react';
import { CheckCheck, Clock3, TriangleAlert } from 'lucide-react';
import type { CrewMember, Mission } from '@/api/crew';
import { ErrorNote } from '@/components/crew/parts';
import { Lumey } from '@/components/crew/Lumey';
import { MarkdownView } from '@/components/editor/MarkdownView';
import { Button, Select, Textarea } from '@/components/ui';
import { useCreateTaskComment, useTaskComments } from '@/hooks/useComments';
import { formatRelative } from '@/lib/formatters';
import type { TaskComment } from '@/lib/agentTalk';

/** The agent's own picture, or a person's initial. */
export function TalkAvatar({ author }: { author: TaskComment['author'] }) {
  if (author?.agentProfile) return <span className="shrink-0"><Lumey character={author.agentProfile.character} color={author.agentProfile.color} name={author.name} size={28} decorative /></span>;
  return <span aria-hidden className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-brand-100 text-xs font-semibold text-brand-600 dark:bg-brand-500/20 dark:text-brand-300">{author?.name?.charAt(0) ?? '?'}</span>;
}

export function Delivery({ comment }: { comment: TaskComment }) {
  if (!comment.agentMessages?.length) return null;
  return (
    <ul className="mt-1 space-y-0.5 text-xs" aria-live="polite">
      {comment.agentMessages.map((m) => m.problem ? (
        <li key={m.id} className="flex items-start gap-1.5 text-amber-700 dark:text-amber-300"><TriangleAlert size={13} className="mt-0.5 shrink-0" /><span>{m.agent.name} did not read this. {m.problem}</span></li>
      ) : m.readAt ? (
        <li key={m.id} className="flex items-center gap-1.5 text-content-secondary"><CheckCheck size={13} className="shrink-0 text-emerald-600 dark:text-emerald-400" />{m.agent.name} read this {formatRelative(m.readAt)}</li>
      ) : (
        <li key={m.id} className="flex items-center gap-1.5 text-content-secondary"><Clock3 size={13} className="shrink-0" />{m.agent.name} reads this before its next step</li>
      ))}
    </ul>
  );
}

const escape = (s: string) => `<p>${s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>')}</p>`;

/** Write to someone on the team while they work. The same conversation is on the card. */
export function MissionChat({ mission, canWrite }: { mission: Pick<Mission, 'taskId' | 'status' | 'crew' | 'steps'>; canWrite: boolean }) {
  const { data } = useTaskComments(mission.taskId);
  const send = useCreateTaskComment(mission.taskId);
  const [text, setText] = useState('');
  const [to, setTo] = useState('');
  const comments = ((data ?? []) as TaskComment[]).filter((c) => c.kind !== 'story_update');
  const builders = mission.crew.filter((c) => c.canWrite);
  const busy = mission.steps.find((s) => s.status === 'RUNNING' && s.kind !== 'REVIEW' && s.kind !== 'PLAN')?.agentId;
  const agentId = to || (builders.some((b) => b.agentId === busy) ? busy : builders[0]?.agentId) || '';
  const open = canWrite && builders.length > 0 && !['COMPLETED', 'CANCELLED', 'AWAITING_REVIEW'].includes(mission.status);
  const submit = () => {
    if (!text.trim() || send.isPending) return;
    send.mutate({ content: escape(text.trim()), toAgentIds: [agentId] }, { onSuccess: () => setText('') });
  };
  return (
    <div className="space-y-3 px-4 py-3">
      {comments.length ? (
        <ul className="max-h-96 space-y-3 overflow-y-auto">
          {comments.map((c) => (
            <li key={c.id} className="flex gap-2.5">
              <TalkAvatar author={c.author} />
              <div className="min-w-0 flex-1"><p className="text-sm"><span className="font-medium text-content">{c.author?.name}</span> <span className="text-xs text-content-secondary">{c.agentMessages?.length ? `to ${c.agentMessages.map((m) => m.agent.name).join(', ')} · ` : ''}{formatRelative(c.createdAt)}</span></p><MarkdownView content={c.content} compact /><Delivery comment={c} /></div>
            </li>
          ))}
        </ul>
      ) : <p className="text-sm text-content-secondary">{open ? 'Nobody has written yet. Tell someone what to do differently; they read it before their next step.' : 'Nobody wrote on this mission.'}</p>}
      {open && (
        <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); submit(); }}>
          <Textarea aria-label="Your message" rows={2} maxLength={4000} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); submit(); } }} placeholder="Use the date helper we already have." />
          <div className="flex items-center gap-2">
            <Select aria-label="Who should read it" className="!w-auto" value={agentId} onChange={(e) => setTo(e.target.value)}>{builders.map((b: CrewMember) => <option key={b.agentId} value={b.agentId}>To {b.name}</option>)}</Select>
            <Button type="submit" size="sm" className="ml-auto" disabled={!text.trim()} loading={send.isPending}>Send</Button>
          </div>
          <ErrorNote error={send.error} fallback="That was not sent." />
        </form>
      )}
    </div>
  );
}

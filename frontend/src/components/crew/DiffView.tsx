import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { memo, useState } from 'react';
import { Check, ChevronRight, MessageSquarePlus, Trash2, Undo2 } from 'lucide-react';
import { addLineComment, getMissionDiff, removeLineComment, settleLineComment, type LineComment, type Mission } from '@/api/crew';
import { Button, Textarea } from '@/components/ui';
import { cn } from '@/lib/cn';
import { useAuthStore } from '@/stores/authStore';
import { ErrorNote } from './parts';

/** Split a git diff into its files. */
export function splitDiff(text: string): { path: string; lines: string[] }[] {
  return text.split(/^(?=diff --git )/m).filter((p) => p.startsWith('diff --git ')).map((part) => {
    const lines = part.replace(/\n$/, '').split('\n');
    const named = lines.find((l) => l.startsWith('+++ ') && !l.endsWith('/dev/null')) ?? lines.find((l) => l.startsWith('--- '));
    const path = named ? named.slice(6) : lines[0].replace(/^diff --git a\/(.*) b\/.*$/, '$1');
    const start = lines.findIndex((l) => l.startsWith('@@'));
    return { path: path.replace(/\t$/, ''), lines: start < 0 ? ['(no text changes to show)'] : lines.slice(start) };
  });
}

export interface DiffLine {
  text: string;
  /** Its number in the file before and after. Null where it does not exist. */
  before: number | null;
  after: number | null;
}

/** Give every line of a file's diff its numbers, from the hunk headers. */
export function numberLines(lines: string[]): DiffLine[] {
  let [before, after] = [0, 0];
  let inside = false;
  return lines.map((text) => {
    const hunk = /^@@ -(\d+)[,\d]* \+(\d+)[,\d]* @@/.exec(text);
    if (hunk) { [before, after, inside] = [Number(hunk[1]), Number(hunk[2]), true]; return { text, before: null, after: null }; }
    if (!inside || text.startsWith('\\')) return { text, before: null, after: null };
    if (text.startsWith('+')) return { text, before: null, after: after++ };
    if (text.startsWith('-')) return { text, before: before++, after: null };
    return { text, before: before++, after: after++ };
  });
}

/** Which line of the diff a comment belongs under, or -1 when its line is gone or not shown. */
export function placeOf(c: Pick<LineComment, 'oldSide' | 'line' | 'nowLine'>, lines: DiffLine[]): number {
  return c.oldSide ? lines.findIndex((l) => l.before === c.line && l.after === null) : c.nowLine === null ? -1 : lines.findIndex((l) => l.after === c.nowLine);
}

function Comment({ c, mission, canComment }: { c: LineComment; mission: Mission; canComment: boolean }) {
  const qc = useQueryClient();
  const me = useAuthStore((s) => s.user?.id);
  const done = { onSuccess: () => void qc.invalidateQueries({ queryKey: ['mission', mission.id] }) };
  const remove = useMutation({ mutationFn: () => removeLineComment(mission.id, c.id), ...done });
  const settle = useMutation({ mutationFn: (v: boolean) => settleLineComment(mission.id, c.id, v), ...done });
  const state = c.resolvedAt ? 'Settled' : !c.stepKey ? 'Not sent yet' : c.now === 'changed' ? 'Sent. The line was changed since' : 'Sent';
  return (
    <div className={cn('mx-4 my-1.5 max-w-2xl whitespace-normal rounded-lg border border-line bg-surface px-3 py-2 font-sans text-sm', c.resolvedAt && 'opacity-60')}>
      <p className="flex flex-wrap items-center gap-x-2 text-xs text-content-secondary"><span className="font-medium text-content">{c.author}</span>{state}
        {canComment && <span className="ml-auto flex">
          {c.stepKey && <Button size="xs" variant="ghost" leadingIcon={c.resolvedAt ? <Undo2 size={12} /> : <Check size={12} />} loading={settle.isPending} onClick={() => settle.mutate(!c.resolvedAt)}>{c.resolvedAt ? 'Open again' : 'Settled'}</Button>}
          {!c.stepKey && c.authorId === me && <Button size="xs" variant="ghost" aria-label="Delete this comment" loading={remove.isPending} onClick={() => remove.mutate()}><Trash2 size={12} /></Button>}</span>}</p>
      <p className="mt-0.5 whitespace-pre-wrap break-words text-content">{c.body}</p>
      <ErrorNote error={remove.error ?? settle.error} fallback="That did not work." />
    </div>
  );
}

function Write({ mission, path, line, onClose }: { mission: Mission; path: string; line: DiffLine; onClose: () => void }) {
  const qc = useQueryClient();
  const [body, setBody] = useState('');
  const add = useMutation({
    mutationFn: () => addLineComment(mission.id, { path, line: (line.after ?? line.before)!, ...(line.after === null ? { oldSide: true } : {}), body: body.trim() }),
    onSuccess: async () => { await qc.invalidateQueries({ queryKey: ['mission', mission.id] }); onClose(); },
  });
  return (
    <form className="mx-4 my-1.5 max-w-2xl space-y-2 whitespace-normal rounded-lg border border-accent bg-surface p-3 font-sans" onSubmit={(e) => { e.preventDefault(); add.mutate(); }}>
      <Textarea autoFocus rows={2} maxLength={2_000} aria-label={`Comment on line ${line.after ?? line.before} of ${path}`} placeholder="What should be different here?" value={body} onChange={(e) => setBody(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }} />
      <ErrorNote error={add.error} fallback="Could not save the comment." />
      <div className="flex items-center gap-2"><Button type="submit" size="sm" disabled={!body.trim()} loading={add.isPending}>Add comment</Button><Button type="button" size="sm" variant="ghost" onClick={onClose}>Cancel</Button><span className="text-xs text-content-secondary">The team gets it when you ask for changes.</span></div>
    </form>
  );
}

const FileDiff = memo(function FileDiff({ mission, path, lines, canComment }: { mission: Mission; path: string; lines: DiffLine[]; canComment: boolean }) {
  const [writing, setWriting] = useState<number | null>(null);
  const comments = mission.lineComments.filter((c) => c.path === path).map((c) => ({ c, at: placeOf(c, lines) }));
  const lost = comments.filter((x) => x.at < 0);
  return (
    <div className="overflow-x-auto bg-surface-muted py-2 font-mono text-xs leading-relaxed">
      {lost.map(({ c }) => <div key={c.id}><p className="mt-1 truncate px-4 text-content-secondary">About a line that is not shown any more: <code>{c.quote.trim()}</code></p><Comment c={c} mission={mission} canComment={canComment} /></div>)}
      {lines.map((l, i) => {
        const at = l.after ?? l.before;
        return (
          <div key={i}>
            <div className={cn('group flex w-max min-w-full pr-4', l.text.startsWith('+') ? 'bg-emerald-500/10 text-emerald-800 dark:text-emerald-300' : l.text.startsWith('-') ? 'bg-rose-500/10 text-rose-800 dark:text-rose-300' : l.text.startsWith('@@') ? 'text-accent' : 'text-content-secondary')}>
              {canComment && at !== null
                ? <button type="button" aria-label={`Comment on ${l.after === null ? 'removed ' : ''}line ${at}`} onClick={() => setWriting(i)} className="sticky left-0 flex w-14 shrink-0 items-center justify-end gap-1 bg-surface-muted pr-2 tabular-nums text-content-secondary hover:text-accent focus-visible:text-accent"><MessageSquarePlus size={12} className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100" />{at}</button>
                : <span className="sticky left-0 w-14 shrink-0 bg-surface-muted pr-2 text-right tabular-nums text-content-secondary">{at}</span>}
              <span className="whitespace-pre pl-2">{l.text || ' '}</span>
            </div>
            {comments.filter((x) => x.at === i).map(({ c }) => <Comment key={c.id} c={c} mission={mission} canComment={canComment} />)}
            {writing === i && <Write mission={mission} path={path} line={l} onClose={() => setWriting(null)} />}
          </div>);
      })}
    </div>
  );
}, (a, b) => a.lines === b.lines && a.canComment === b.canComment && a.mission.id === b.mission.id && JSON.stringify(a.mission.lineComments) === JSON.stringify(b.mission.lineComments));

export function DiffView({ mission, canComment = false }: { mission: Mission; canComment?: boolean }) {
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const key = mission.files.map((f) => `${f.path}:${f.added}:${f.removed}`).join();
  const { data, error } = useQuery({
    queryKey: ['mission-diff', mission.id, key], enabled: mission.files.length > 0,
    queryFn: async () => new Map(splitDiff((await getMissionDiff(mission.id)).text).map((p) => [p.path, numberLines(p.lines)])),
  });
  if (!mission.files.length) return <p className="p-4 text-sm text-content-secondary">No files have changed yet.</p>;
  if (error) return <div className="p-4"><ErrorNote error={error} fallback="Could not load the changes." /></div>;
  const may = canComment && ['RUNNING', 'PAUSED', 'BLOCKED', 'AWAITING_REVIEW'].includes(mission.status);
  return (
    <div className="divide-y divide-line">
      {mission.files.map((f) => {
        const open = !closed.has(f.path);
        const lines = data?.get(f.path);
        return (
          <div key={f.path}>
            <button type="button" aria-expanded={open} onClick={() => setClosed((s) => { const n = new Set(s); if (!n.delete(f.path)) n.add(f.path); return n; })} className="flex w-full items-center gap-2 px-4 py-2 text-left text-sm hover:bg-surface-muted">
              <ChevronRight size={14} className={cn('shrink-0 transition-transform', open && 'rotate-90')} /><span className="min-w-0 flex-1 break-all font-mono text-content">{f.path}</span><span className="text-emerald-700 dark:text-emerald-400">+{f.added}</span><span className="text-rose-600 dark:text-rose-400">−{f.removed}</span>
            </button>
            {open && (lines ? <FileDiff mission={mission} path={f.path} lines={lines} canComment={may} /> : <p className="bg-surface-muted px-4 py-2 text-xs text-content-secondary">{data ? 'Not shown: the change is too long.' : 'Loading…'}</p>)}
          </div>);
      })}
    </div>
  );
}

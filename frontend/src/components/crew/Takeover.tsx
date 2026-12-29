import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, FilePlus2, Hand, Loader2 } from 'lucide-react';
import { handBackMission, listTakeoverFiles, readTakeoverFile, writeTakeoverFile, type Mission } from '@/api/crew';
import { Button, Field, Input, Textarea, useConfirm } from '@/components/ui';
import { cn } from '@/lib/cn';
import { useAuthStore } from '@/stores/authStore';
import { ErrorNote } from './parts';

/** Small changes without leaving the browser. For more, there is the folder. */
function Files({ mission, mine, onDirty }: { mission: Mission; mine: boolean; onDirty: (dirty: boolean) => void }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const { data, error } = useQuery({ queryKey: ['takeover-files', mission.id], queryFn: () => listTakeoverFiles(mission.id), refetchInterval: 10_000 });
  const [find, setFind] = useState('');
  const [fresh, setFresh] = useState('');
  const [open, setOpen] = useState<{ path: string; version: string | null; saved: string; text: string } | null>(null);
  const dirty = !!open && (open.version === null || open.text !== open.saved);
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  const load = useMutation({ mutationFn: (path: string) => readTakeoverFile(mission.id, path), onSuccess: (f) => setOpen({ path: f.path, version: f.version, saved: f.content, text: f.content }) });
  const save = useMutation({
    mutationFn: (content: string | null) => writeTakeoverFile(mission.id, { path: open!.path, content, version: open!.version }),
    onSuccess: (r, content) => { setOpen((o) => (content === null || !o ? null : { ...o, version: r.version, saved: content })); void qc.invalidateQueries({ queryKey: ['takeover-files', mission.id] }); },
  });
  const leave = async () => !dirty || confirm({ title: 'Leave this file?', body: `What you changed in ${open!.path} is not saved.`, confirmLabel: 'Leave without saving', tone: 'danger' });
  const go = async (path: string) => { if (await leave()) { save.reset(); load.mutate(path); } };
  const shown = (data?.files ?? []).filter((f) => f.path.toLowerCase().includes(find.trim().toLowerCase())).sort((a, b) => Number(b.changed) - Number(a.changed));
  return (
    <div className="grid gap-3 md:grid-cols-[260px_1fr]">
      <div className="space-y-2">
        <Input aria-label="Find a file" placeholder="Find a file" value={find} onChange={(e) => setFind(e.target.value)} />
        <ul className="max-h-80 overflow-auto rounded-lg border border-line bg-surface text-xs" aria-label="Files">
          {shown.slice(0, 200).map((f) => <li key={f.path}><button type="button" aria-current={open?.path === f.path} onClick={() => void go(f.path)} className={cn('flex w-full items-center gap-2 px-2.5 py-1.5 text-left font-mono hover:bg-surface-muted', open?.path === f.path ? 'bg-accent-soft text-accent' : 'text-content')}><span className="min-w-0 flex-1 break-all">{f.path}</span>{f.changed && <span className="shrink-0 font-sans text-content-secondary">changed</span>}</button></li>)}
          {shown.length > 200 && <li className="px-2.5 py-1.5 text-content-secondary">And {shown.length - 200} more. Type to find them.</li>}
          {data && !shown.length && <li className="px-2.5 py-3 text-content-secondary">No file like that.</li>}
        </ul>
        {!!data?.deleted.length && <p className="break-words text-xs text-content-secondary">Deleted: {data.deleted.join(', ')}</p>}
        {mine && <form className="flex gap-2" onSubmit={async (e) => { e.preventDefault(); if (await leave()) { save.reset(); setOpen({ path: fresh.trim(), version: null, saved: '', text: '' }); setFresh(''); } }}><Input aria-label="Name of a new file" placeholder="src/new-file.ts" value={fresh} onChange={(e) => setFresh(e.target.value)} /><Button type="submit" size="sm" variant="secondary" aria-label="Create this file" disabled={!fresh.trim()}><FilePlus2 size={14} /></Button></form>}
        <ErrorNote error={error ?? load.error} fallback="Could not open that." />
      </div>
      {open ? <div className="space-y-2">
        <p className="break-all font-mono text-xs text-content">{open.path}{open.version === null && ' (new)'}</p>
        <Textarea aria-label={`Contents of ${open.path}`} rows={18} spellCheck={false} readOnly={!mine} className="whitespace-pre font-mono !text-xs" value={open.text} onChange={(e) => setOpen({ ...open, text: e.target.value })}
          onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); if (dirty && mine) save.mutate(open.text); } }} />
        <ErrorNote error={save.error} fallback="Could not save the file." />
        {mine && <div className="flex items-center gap-2"><Button size="sm" disabled={!dirty} loading={save.isPending} onClick={() => save.mutate(open.text)}>Save file</Button>{open.version !== null && <Button size="sm" variant="ghost" onClick={async () => { if (await confirm({ title: `Delete ${open.path}?`, body: 'It is removed from the mission’s branch when you hand back.', confirmLabel: 'Delete file', tone: 'danger' })) save.mutate(null); }}>Delete</Button>}{!dirty && <span role="status" className="text-xs text-content-secondary">Saved</span>}</div>}
      </div> : <p className="flex items-center justify-center rounded-lg border border-dashed border-line p-6 text-center text-sm text-content-secondary">{load.isPending ? 'Opening…' : 'Choose a file to look at or change.'}</p>}
    </div>
  );
}

/** A person has the work. Everything they need to do their part and give it back. */
export function Takeover({ mission, canRun }: { mission: Mission; canRun: boolean }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const me = useAuthStore((s) => s.user);
  const t = mission.takeover!;
  const mine = me?.id === t.byId;
  const mayReturn = canRun && (mine || me?.role === 'SUPER_ADMIN');
  const open = mission.steps.filter((s) => (s.kind === 'WORK' || s.kind === 'FIX') && s.status !== 'DONE' && s.status !== 'SKIPPED');
  const [finished, setFinished] = useState<string[]>([]);
  const [note, setNote] = useState('');
  const [dirty, setDirty] = useState(false);
  const back = useMutation({ mutationFn: () => handBackMission(mission.id, { ...(note.trim() ? { note: note.trim() } : {}), finished }), onSettled: () => { for (const k of ['mission', 'missions', 'crew']) void qc.invalidateQueries({ queryKey: [k] }); } });
  return (
    <section aria-label="Taken over" className="space-y-4 rounded-xl border border-violet-400/60 bg-surface p-4">
      <div><h2 className="flex items-center gap-2 text-base font-semibold text-content"><Hand size={17} />{mine ? 'You have the work' : `${t.byName} has the work`}</h2><p className="text-sm text-content-secondary">{mine ? 'The agents wait. Make your changes, then hand it back and they carry on from there.' : `The agents wait until ${t.byName} hands it back.`}</p></div>
      {t.dir ? <>
        <div className="flex flex-wrap items-center gap-2 text-sm"><span className="text-content">Open this folder in your editor:</span><code className="min-w-0 break-all rounded bg-surface-muted px-2 py-1 text-xs text-content">{t.dir}</code><Button size="sm" variant="ghost" leadingIcon={<Copy size={13} />} onClick={() => void navigator.clipboard.writeText(t.dir!)}>Copy</Button></div>
        <p className="text-xs text-content-secondary">It is on the computer Lumey runs on. Files that git ignores are not kept.</p>
        <details><summary className="cursor-pointer text-sm font-medium text-content">Or change files right here</summary><div className="mt-3"><Files mission={mission} mine={mine} onDirty={setDirty} /></div></details>
      </> : <p className="flex items-center gap-2 text-sm text-content-secondary"><Loader2 size={14} className="animate-spin motion-reduce:animate-none" />Stopping the agents and opening their work…</p>}
      {mayReturn && t.dir && <form className="space-y-3 border-t border-line pt-4" onSubmit={async (e) => { e.preventDefault(); if (!dirty || await confirm({ title: 'Hand back without the open file?', body: 'You have changes in a file that are not saved. They will be lost.', confirmLabel: 'Hand back anyway', tone: 'danger' })) back.mutate(); }}>
        {open.length > 0 && <fieldset className="space-y-1.5"><legend className="mb-1.5 text-sm font-medium text-content">Which steps did you finish?</legend>{open.map((s) => <label key={s.key} className="flex items-start gap-2 text-sm text-content"><input type="checkbox" className="mt-1 accent-accent" checked={finished.includes(s.key)} onChange={(e) => setFinished(e.target.checked ? [...finished, s.key] : finished.filter((k) => k !== s.key))} />{s.title}</label>)}<p className="text-xs text-content-secondary">The team does the others.</p></fieldset>}
        <Field label="Anything the team should know or do next?"><Textarea rows={2} maxLength={4_000} value={note} onChange={(e) => setNote(e.target.value)} placeholder="I rewrote the parser. Please add tests for empty input." /></Field>
        <ErrorNote error={back.error} fallback="Could not hand it back." />
        <Button type="submit" loading={back.isPending}>Hand back to the team</Button>
      </form>}
    </section>
  );
}

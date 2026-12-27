import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { getMissionDiff, type Mission } from '@/api/crew';
import { cn } from '@/lib/cn';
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

export function DiffView({ mission }: { mission: Mission }) {
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const key = mission.files.map((f) => `${f.path}:${f.added}:${f.removed}`).join();
  const { data, error } = useQuery({ queryKey: ['mission-diff', mission.id, key], queryFn: () => getMissionDiff(mission.id), enabled: mission.files.length > 0 });
  if (!mission.files.length) return <p className="p-4 text-sm text-content-secondary">No files have changed yet.</p>;
  if (error) return <div className="p-4"><ErrorNote error={error} fallback="Could not load the changes." /></div>;
  const parts = data ? splitDiff(data.text) : [];
  return (
    <div className="divide-y divide-line">
      {mission.files.map((f) => {
        const open = !closed.has(f.path);
        const part = parts.find((p) => p.path === f.path);
        return (
          <div key={f.path}>
            <button type="button" aria-expanded={open} onClick={() => setClosed((s) => { const n = new Set(s); if (!n.delete(f.path)) n.add(f.path); return n; })} className="flex w-full items-center gap-2 px-4 py-2 text-left text-sm hover:bg-surface-muted">
              <ChevronRight size={14} className={cn('shrink-0 transition-transform', open && 'rotate-90')} /><span className="min-w-0 flex-1 break-all font-mono text-content">{f.path}</span><span className="text-emerald-700 dark:text-emerald-400">+{f.added}</span><span className="text-rose-600 dark:text-rose-400">−{f.removed}</span>
            </button>
            {open && <pre className="overflow-x-auto bg-surface-muted py-2 text-xs leading-relaxed">{(part?.lines ?? [data ? '(not shown: the change is too long)' : 'Loading…']).map((l, i) => (
              <div key={i} className={cn('px-4', l.startsWith('+') ? 'bg-emerald-500/10 text-emerald-800 dark:text-emerald-300' : l.startsWith('-') ? 'bg-rose-500/10 text-rose-800 dark:text-rose-300' : l.startsWith('@@') ? 'text-accent' : 'text-content-secondary')}>{l || ' '}</div>))}</pre>}
          </div>);
      })}
    </div>
  );
}

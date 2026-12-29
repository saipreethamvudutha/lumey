import { useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { listMoves, type MoveFilter } from '@/api/oversight';
import { ErrorNote } from '@/components/crew/parts';
import { MoveList, Nothing } from '@/components/oversight/parts';
import { Button, Select } from '@/components/ui';
import { useProjects } from '@/hooks/useProjects';

/** Every card move on every board this person can open. */
export function MovesPage() {
  const { data: projects } = useProjects();
  const [f, setF] = useState<MoveFilter>({});
  const q = useInfiniteQuery({ queryKey: ['card-moves', f], queryFn: ({ pageParam }) => listMoves(f, pageParam), initialPageParam: undefined as string | undefined, getNextPageParam: (p) => p.next ?? undefined, refetchInterval: (s) => ((s.state.data?.pages.length ?? 0) > 1 ? false : 10_000) });
  const moves = q.data?.pages.flatMap((p) => p.moves) ?? [];
  return (
    <div className="mx-auto w-full max-w-4xl space-y-4 px-4 py-6">
      <header className="flex flex-wrap items-end gap-3"><div><h1 className="text-2xl font-semibold text-content">Board log</h1><p className="text-sm text-content-secondary">Who moved which card, when and why. The record cannot be edited.</p></div>
        <div className="ml-auto flex gap-2">
          <Select aria-label="Project" className="!w-auto" value={f.projectId ?? ''} onChange={(e) => setF({ ...f, projectId: e.target.value || undefined })}><option value="">Every project</option>{((projects ?? []) as { id: string; name: string }[]).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</Select>
          <Select aria-label="Moved by" className="!w-auto" value={f.by ?? ''} onChange={(e) => setF({ ...f, by: (e.target.value || undefined) as MoveFilter['by'] })}><option value="">People and agents</option><option value="HUMAN">People</option><option value="AGENT">Agents</option></Select>
        </div></header>
      <ErrorNote error={q.error} fallback="Could not load the log." />
      {q.data && (moves.length ? <div className="rounded-xl border border-line bg-surface px-4"><MoveList moves={moves} /></div> : <Nothing>No card has moved.</Nothing>)}
      {q.hasNextPage && <div className="text-center"><Button variant="secondary" loading={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>Show older moves</Button></div>}
    </div>
  );
}

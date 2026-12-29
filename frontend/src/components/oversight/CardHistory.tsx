import { useQuery } from '@tanstack/react-query';
import { listTaskMoves } from '@/api/oversight';
import { ErrorNote } from '@/components/crew/parts';
import { MoveList } from './parts';

/** The card's whole path across the board. */
export function CardHistory({ taskId }: { taskId: string }) {
  const { data, error } = useQuery({ queryKey: ['task-moves', taskId], queryFn: () => listTaskMoves(taskId), refetchInterval: 15_000 });
  return (
    <section aria-label="Card history" className="rounded-xl border border-line p-3">
      <h3 className="text-sm font-semibold text-content">Card history</h3>
      <ErrorNote error={error} fallback="Could not load the history." />
      {data && (data.length ? <MoveList moves={[...data].reverse()} onCard /> : <p className="mt-1 text-sm text-content-secondary">This card has not moved yet.</p>)}
    </section>
  );
}

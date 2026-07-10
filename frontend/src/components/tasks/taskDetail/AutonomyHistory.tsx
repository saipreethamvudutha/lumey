import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { listAutonomyGrants } from '@/api/tasks';
import { formatRelative } from '@/lib/formatters';
import { AUTONOMY_LABELS } from './constants';

/**
 * Autonomy-grant audit — a collapsible "who changed the agent's leash, when"
 * history under the autonomy selector. Lazily fetched on expand (governance
 * detail most viewers never open). Read-only; the trail is append-only server-side.
 */
export function AutonomyHistory({ taskId }: { taskId: string }) {
  const [open, setOpen] = useState(false);
  const { data: grants } = useQuery({
    queryKey: ['autonomy-grants', taskId],
    queryFn: () => listAutonomyGrants(taskId),
    enabled: open,
  });
  return (
    <div className="mt-1.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="text-[10.5px] font-medium text-content-muted hover:text-content-secondary"
      >
        {open ? '▾' : '▸'} Autonomy history
      </button>
      {open && (
        <ul className="mt-1 space-y-1 border-l border-line pl-2.5">
          {!grants?.length ? (
            <li className="text-[10.5px] text-content-muted">No changes recorded.</li>
          ) : (
            grants.map((g) => (
              <li key={g.id} className="text-[10.5px] text-content-secondary">
                <span className="font-medium text-content">{g.changedBy?.name ?? 'System'}</span>{' '}
                {g.fromMode ? (
                  <>set autonomy <span className="font-mono">{AUTONOMY_LABELS[g.fromMode] ?? g.fromMode}</span> → <span className="font-mono">{AUTONOMY_LABELS[g.toMode] ?? g.toMode}</span></>
                ) : (
                  <>created with <span className="font-mono">{AUTONOMY_LABELS[g.toMode] ?? g.toMode}</span></>
                )}{' '}
                · {formatRelative(g.createdAt)}
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
}

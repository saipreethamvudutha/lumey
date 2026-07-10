import { useEffect, useMemo, useState } from 'react';
import * as taskApi from '@/api/tasks';
import { useKanbanSelection } from '@/stores/kanbanSelectionStore';

interface UseKanbanBulkSelectionArgs {
  projectId: string;
  productId?: string;
  tasks: any[];
  tasksByStatus: Record<string, any[]>;
  flatVisible: any[];
}

/**
 * Kanban multi-select wiring: scopes the selection store to the current
 * project, prunes stale ids after refetches, exposes the "select all in
 * column" handler (which reaches past the loaded page), and memoizes the
 * visible-id list used for shift-click range selection.
 */
export function useKanbanBulkSelection({
  projectId,
  productId,
  tasks,
  tasksByStatus,
  flatVisible,
}: UseKanbanBulkSelectionArgs) {
  // ─── Selection store wiring ───
  // Reset selection when the user navigates between projects so a stale
  // task id from elsewhere can't sneak into a bulk PATCH (defense in depth
  // — the backend rejects it too).
  const setSelectionScope = useKanbanSelection((s) => s.setProjectScope);
  const selectMany = useKanbanSelection((s) => s.selectMany);
  const deselectMany = useKanbanSelection((s) => s.deselectMany);
  const pruneStale = useKanbanSelection((s) => s.pruneStale);

  // "Select all in column" needs to cover tasks that haven't been paged in
  // yet — otherwise on a 1,000-task project you'd only ever be able to bulk-
  // act on the first 200. We fetch the flat id list for the column on demand
  // (server-side filter + visibility identical to the listing) and feed it
  // into the selection store. Per-column in-flight state hides the click
  // briefly so a slow request doesn't look like a no-op.
  const [selectingColumn, setSelectingColumn] = useState<string | null>(null);
  const handleColumnSelectAll = async (status: string, currentlyAllSelected: boolean) => {
    if (currentlyAllSelected) {
      // Deselect is cheap — we already know every loaded id, and any
      // unloaded id can't be selected, so loaded == selected for this column.
      const loadedIds = (tasksByStatus[status] ?? []).map((t: any) => t.id);
      deselectMany(loadedIds);
      return;
    }
    try {
      setSelectingColumn(status);
      const params: Record<string, string> = { status };
      if (productId) params.productId = productId;
      const ids = await taskApi.getTaskIds(projectId, params);
      selectMany(ids);
    } catch {
      // Fall back to the loaded slice so the click isn't a complete no-op.
      const loadedIds = (tasksByStatus[status] ?? []).map((t: any) => t.id);
      selectMany(loadedIds);
    } finally {
      setSelectingColumn(null);
    }
  };
  useEffect(() => { setSelectionScope(projectId); }, [projectId, setSelectionScope]);
  // After every refetch (which is what react-query triggers on a bulk
  // mutation invalidate), prune ids that are no longer in the live list.
  // Without this, a deleted task lingers in the selection set, the count
  // badge lies, and the next bulk action quietly errors per stale id
  // (kanban follow-up #24).
  useEffect(() => {
    if (!tasks) return;
    pruneStale(tasks.map((t: any) => t.id));
  }, [tasks, pruneStale]);
  // Memoize the visible-id list once per render — used for shift-click range
  // selection in SortableTaskCard.
  const visibleIds = useMemo(() => flatVisible.map((t) => t.id), [flatVisible]);

  return { selectingColumn, handleColumnSelectAll, visibleIds };
}

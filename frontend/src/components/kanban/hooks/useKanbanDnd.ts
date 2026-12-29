import { useState } from 'react';
import { useSensor, useSensors, type DragStartEvent, type DragEndEvent } from '@dnd-kit/core';
import { extractApiErrorMessage } from '@/lib/apiErrorMessage';
import { useKanbanSelection } from '@/stores/kanbanSelectionStore';
import { NoDndPointerSensor } from '../NoDndPointerSensor';
import type { MoveErrorState } from '../MoveErrorToast';

interface UseKanbanDndArgs {
  canMove: boolean;
  tasks: any[];
  moveTask: { mutateAsync: (args: { id: string; status: string; expectedUpdatedAt?: string }) => Promise<unknown> };
}

/**
 * ─── Drag-and-drop wiring ───
 * Owns the drag sensors, the active-drag ghost target, the move-error toast
 * state, and the drag start/end handlers (including the multi-select "move
 * the whole selection" path and optimistic-lock conflict surfacing).
 */
export function useKanbanDnd({ canMove, tasks, moveTask }: UseKanbanDndArgs) {
  const [activeTask, setActiveTask] = useState<any>(null);
  // 2026-05-23 product owner report: silent rollback on move failure was making the
  // board feel "broken" — drag a Review card to Done, nothing happens, no
  // feedback. Surface the actual server error so the user knows whether
  // it's a permission, an acceptance-criteria gate, an illegal transition,
  // or something else. Auto-dismisses after 6s.
  //
  // 2026-05-23 v2 (this PR): the toast also carries the task that failed
  // so the user can click into it directly. The most common failure is
  // "N acceptance criteria still unchecked" — the user needs to open the
  // task, tick them, then drag again. Without this button they had to
  // hunt for the card on the board, click it, find the AC section,
  // come back, drag again. Now it's one click.
  const [moveError, setMoveError] = useState<MoveErrorState | null>(null);

  const sensors = useSensors(
    // Custom sensor: skip pointer events that originated inside (or
    // descend from) any element marked `data-no-dnd`. Without this,
    // clicking the per-card selection checkbox + a 9px wiggle (i.e.
    // exceeding the activation distance) starts a drag instead of a
    // toggle (kanban follow-up #17). The selection checkbox + every
    // BulkActionBar trigger carry the data-no-dnd attribute.
    useSensor(NoDndPointerSensor, { activationConstraint: { distance: 8 } }),
  );

  const handleDragStart = (event: DragStartEvent) => {
    if (!canMove) return;
    const task = event.active.data.current?.task;
    if (task) setActiveTask(task);
  };

  // Surfaces the server's rejection message into the `moveError` toast.
  // Extraction logic lives in `lib/apiErrorMessage.ts` so it's unit-tested
  // independently from this 900-line component (the test pins the
  // contract that every surface relies on for "what does the user see
  // when a mutation rejects").
  //
  // `task` is optional — when supplied, the toast renders an "Open task"
  // button that opens the task detail modal so the user can immediately
  // address the cause (tick the unchecked AC, etc.).
  const showMoveError = (
    err: unknown,
    fallback = 'Could not move that task.',
    task?: { id: string; title?: string },
  ) => {
    setMoveError({
      message: extractApiErrorMessage(err, fallback),
      taskId: task?.id,
      taskTitle: task?.title,
    });
    // 8 seconds — the original 6s was tight for multi-clause errors
    // like "Cannot mark this task Done — 3 acceptance criteria are still
    // unchecked." and most users want to click "Open task" before it
    // auto-dismisses.
    setTimeout(() => setMoveError(null), 8000);
  };

  const handleDragEnd = async (event: DragEndEvent) => {
    setActiveTask(null);
    if (!canMove) return;
    const { active, over } = event;
    if (!over) return;

    const taskId = active.id as string;
    const activeTaskData = active.data.current?.task;
    if (!activeTaskData) return;

    let targetStatus: string | undefined;
    if (over.data.current?.type === 'column') {
      targetStatus = over.data.current.status;
    } else if (over.data.current?.type === 'task') {
      targetStatus = over.data.current.task.status;
    }
    if (!targetStatus || targetStatus === activeTaskData.status) return;

    // QA K-H3: if the dragged card is part of an active multi-selection,
    // move the WHOLE selection to the target column. Power users select
    // 8 cards then drag one expecting all 8 to follow (Linear/Asana
    // behaviour). Limited to selection cards in the same source status
    // — dragging a TODO card doesn't sweep selected DONE cards along.
    const selectedIds = useKanbanSelection.getState().selected;
    const draggedIsSelected = selectedIds.has(taskId);
    if (draggedIsSelected && selectedIds.size > 1) {
      const movable = (tasks ?? [])
        .filter((t: any) => selectedIds.has(t.id) && t.status === activeTaskData.status)
        .map((t: any) => ({ id: t.id, expectedUpdatedAt: t.updatedAt }));
      // Fire each move sequentially via mutateAsync so we can surface a
      // single combined error if anything fails. The optimistic-update +
      // rollback inside the hook still runs per-task; the await here
      // gives us the error to display. Each move carries its own
      // expectedUpdatedAt so a card someone else just moved 409s instead
      // of getting clobbered.
      const failures: string[] = [];
      for (const { id, expectedUpdatedAt } of movable) {
        try {
          await moveTask.mutateAsync({ id, status: targetStatus, expectedUpdatedAt });
        } catch (err) {
          failures.push(extractApiErrorMessage(err, 'Move failed'));
        }
      }
      if (failures.length > 0) {
        // Dedupe identical failure messages so the toast doesn't read like
        // "Cannot transition to Done. Cannot transition to Done. Cannot…"
        const unique = Array.from(new Set(failures));
        const summary =
          failures.length === movable.length
            ? `Couldn't move ${failures.length} task${failures.length === 1 ? '' : 's'}: ${unique.join(' · ')}`
            : `${failures.length} of ${movable.length} moves failed: ${unique.join(' · ')}`;
        // Bulk failures don't get a single "Open task" target — multiple
        // cards failed, picking one to focus would be arbitrary.
        showMoveError(new Error(summary), summary);
      }
      return;
    }

    try {
      await moveTask.mutateAsync({
        id: taskId,
        status: targetStatus,
        // Optimistic-lock guard: the value the dragging client last saw.
        // If someone else moved this card first, the server 409s and the
        // catch below rolls back + surfaces the conflict.
        expectedUpdatedAt: activeTaskData?.updatedAt,
      });
    } catch (err) {
      // Server rejected the move. The optimistic-update rollback inside
      // useMoveTask's onError has already returned the card to its source
      // column — without this toast the user would see no signal at all
      // and assume drag is broken. Quote the exact server message
      // (acceptance-criteria gate, permission gate, illegal transition,
      // etc.) so the user knows what to fix, AND pass the task so the
      // toast can offer a one-click "Open task" affordance.
      showMoveError(err, undefined, {
        id: taskId,
        title: activeTaskData?.title,
      });
    }
  };

  return { sensors, activeTask, moveError, setMoveError, handleDragStart, handleDragEnd };
}

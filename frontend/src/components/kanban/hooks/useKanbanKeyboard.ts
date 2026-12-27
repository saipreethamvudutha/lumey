import { useEffect } from 'react';
import { TASK_STATUS_ORDER } from '@/lib/constants';
import { useKanbanSelection } from '@/stores/kanbanSelectionStore';

/**
 * Keys that fire shortcuts only when the user isn't typing into an input.
 * Returning true means "skip this keypress, let the input have it".
 */
export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName?.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  if ((el as HTMLElement).isContentEditable) return true;
  return false;
}

const PRIORITY_FROM_KEY: Record<string, 'P0' | 'P1' | 'P2' | 'P3'> = {
  '1': 'P0', '2': 'P1', '3': 'P2', '4': 'P3',
};

interface UseKanbanKeyboardArgs {
  flatVisible: any[];
  focusedTaskId: string | null;
  setFocusedTaskId: (id: string | null) => void;
  tasksByStatus: Record<string, any[]>;
  shortcutsOpen: boolean;
  setShortcutsOpen: (updater: boolean | ((v: boolean) => boolean)) => void;
  quickAdd: { column: string; title: string } | null;
  setQuickAdd: (v: { column: string; title: string } | null) => void;
  expanded: boolean;
  setExpanded: (updater: boolean | ((v: boolean) => boolean)) => void;
  canCreate: boolean;
  canEdit: boolean;
  onTaskClick?: (taskId: string) => void;
  updateTask: { mutate: (args: { id: string; data: { priority: string } }) => void };
  visibleIds: string[];
  setAllSelection: (ids: string[]) => void;
  toggleSelection: (id: string) => void;
  clearSelection: () => void;
  collapsedColumns: Set<string>;
}

/**
 * ─── Keyboard handler ───
 * All board-level keyboard shortcuts: select-all, quick-add, navigation
 * (j/k + arrows), priority digits, column jumps, focus mode, and help.
 */
export function useKanbanKeyboard({
  flatVisible,
  focusedTaskId,
  setFocusedTaskId,
  tasksByStatus,
  shortcutsOpen,
  setShortcutsOpen,
  quickAdd,
  setQuickAdd,
  expanded,
  setExpanded,
  canCreate,
  canEdit,
  onTaskClick,
  updateTask,
  visibleIds,
  setAllSelection,
  toggleSelection,
  clearSelection,
  collapsedColumns,
}: UseKanbanKeyboardArgs) {
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Skip when the user is typing in an input or modifier keys are held.
      if (isTypingTarget(e.target)) return;
      // Cmd/Ctrl-A → select all visible. We DO listen for the modifier here
      // because the existing rule ("ignore modifiers") would block it.
      if ((e.key === 'a' || e.key === 'A') && (e.metaKey || e.ctrlKey)) {
        if (flatVisible.length === 0) return;
        e.preventDefault();
        setAllSelection(visibleIds);
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      // Help — works anywhere on the board.
      if (e.key === '?' || (e.shiftKey && e.key === '/')) {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
        return;
      }

      // Quick add — anchors to the focused task's column or first non-empty.
      if ((e.key === 'c' || e.key === 'C') && canCreate) {
        e.preventDefault();
        const focused = flatVisible.find((t) => t.id === focusedTaskId);
        const column = focused?.status ?? 'TODO';
        setQuickAdd({ column, title: '' });
        return;
      }

      // Esc — close panels first, then drop focus, then clear selection,
      // then exit expanded mode last. Order matters: a user expanding the
      // board to focus on tasks expects Esc to close the help panel first,
      // not exit the focus mode unexpectedly.
      // BulkActionBar has its own Escape handler that fires first when a
      // popover is open; we land here only when the bar's popover is closed.
      if (e.key === 'Escape') {
        if (shortcutsOpen) { setShortcutsOpen(false); return; }
        if (quickAdd)      { setQuickAdd(null); return; }
        if (focusedTaskId) { setFocusedTaskId(null); return; }
        if (useKanbanSelection.getState().selected.size > 0) {
          clearSelection();
          return;
        }
        if (expanded) { setExpanded(false); return; }
        return;
      }

      // F — toggle full-screen / expanded board. Works anywhere; the
      // letter F is unused by the existing shortcuts.
      if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        setExpanded((v) => !v);
        return;
      }

      // Space → toggle selection on focused card. Doesn't depend on the
      // selection set being non-empty; first Space starts a selection.
      if ((e.key === ' ' || e.code === 'Space') && focusedTaskId) {
        e.preventDefault();
        toggleSelection(focusedTaskId);
        return;
      }

      if (flatVisible.length === 0) return;

      // Navigation. Treat ↓ + j as identical, ↑ + k as identical, and arrows
      // as a richer 2-D nav (←→ jumps columns; ↑↓ stays within column).
      const focusedIndex = focusedTaskId
        ? flatVisible.findIndex((t) => t.id === focusedTaskId)
        : -1;

      // J/K — flat list, doesn't care about column boundaries.
      if (e.key === 'j' || e.key === 'J' || e.key === 'ArrowDown') {
        const next = focusedIndex < 0 ? 0 : Math.min(flatVisible.length - 1, focusedIndex + 1);
        if (next !== focusedIndex) {
          e.preventDefault();
          setFocusedTaskId(flatVisible[next].id);
        }
        return;
      }
      if (e.key === 'k' || e.key === 'K' || e.key === 'ArrowUp') {
        const next = focusedIndex < 0 ? 0 : Math.max(0, focusedIndex - 1);
        if (next !== focusedIndex) {
          e.preventDefault();
          setFocusedTaskId(flatVisible[next].id);
        }
        return;
      }
      // Left/right — move focus between columns, picking the first task in the target column.
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        const focused = flatVisible[focusedIndex];
        const currentStatus = focused?.status ?? TASK_STATUS_ORDER[0];
        const colIdx = TASK_STATUS_ORDER.indexOf(currentStatus as any);
        const nextColIdx = e.key === 'ArrowRight'
          ? Math.min(TASK_STATUS_ORDER.length - 1, colIdx + 1)
          : Math.max(0, colIdx - 1);
        for (let i = nextColIdx; i >= 0 && i < TASK_STATUS_ORDER.length;
             i += e.key === 'ArrowRight' ? 1 : -1) {
          const candidate = (tasksByStatus[TASK_STATUS_ORDER[i]] ?? [])[0];
          if (candidate) {
            e.preventDefault();
            setFocusedTaskId(candidate.id);
            return;
          }
        }
        return;
      }

      // Enter — open the focused task.
      if (e.key === 'Enter' && focusedTaskId) {
        e.preventDefault();
        onTaskClick?.(focusedTaskId);
        return;
      }

      // 1-4 → priority on the focused task.
      const prio = PRIORITY_FROM_KEY[e.key];
      if (prio && focusedTaskId && canEdit) {
        const t = flatVisible[focusedIndex];
        if (t && t.priority !== prio) {
          e.preventDefault();
          updateTask.mutate({ id: focusedTaskId, data: { priority: prio } });
        }
        return;
      }

      // 1-5 → jump focus to that column (product owner 2026-05-21 feedback).
      // Repurposed digits — overloads with the priority shortcut above,
      // but only fires when NO task is focused. Predictable: digits-while-
      // focused = set priority, digits-while-unfocused = navigate.
      // Map: 1=Backlog, 2=Todo, 3=In Progress, 4=In Review, 5=Done.
      // Skips a collapsed column's empty placeholder — if the user
      // explicitly folded it, focusing it would be surprising.
      if (!focusedTaskId && /^[1-5]$/.test(e.key)) {
        const colIdx = parseInt(e.key, 10) - 1;
        const target = TASK_STATUS_ORDER[colIdx];
        if (target && !collapsedColumns.has(target)) {
          const candidate = (tasksByStatus[target] ?? [])[0];
          if (candidate) {
            e.preventDefault();
            setFocusedTaskId(candidate.id);
          }
        }
        return;
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
    // dep list matches the original inline effect exactly; setters are stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    flatVisible, focusedTaskId, tasksByStatus, shortcutsOpen, quickAdd, expanded,
    canCreate, canEdit, onTaskClick, updateTask,
    visibleIds, setAllSelection, toggleSelection, clearSelection,
    collapsedColumns,
  ]);
}

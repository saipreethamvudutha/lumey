import { useEffect, useRef, useState } from 'react';
import { useViewport } from '@/hooks/useViewport';
import { useConfirm } from '@/components/ui';
import { cn } from '@/lib/cn';
import { SpawnSubtaskModal } from './SpawnSubtaskModal';
import { useTaskDetail } from './taskDetail/useTaskDetail';
import { TaskDetailHeader } from './taskDetail/TaskDetailHeader';
import { TaskDetailBody } from './taskDetail/TaskDetailBody';

interface TaskDetailModalProps {
  taskId: string;
  projectId: string;
  onClose: () => void;
  /**
   * Sibling task IDs in the surrounding view (kanban column, sprint, search
   * results). When supplied, the J/K keys cycle through them via `onNavigate`.
   */
  siblings?: string[];
  /**
   * Called when the user presses J/K to move to a different task. The parent
   * keeps the slide-over open and just swaps the taskId.
   */
  onNavigate?: (newTaskId: string) => void;
}

/**
 * Slide-in side-panel for task detail. Intentionally NOT the centered Modal
 * primitive — keeping the board visible behind the panel is part of the UX.
 */
export function TaskDetailModal({ taskId, projectId, onClose, siblings, onNavigate }: TaskDetailModalProps) {
  const {
    task,
    isLoading,
    members,
    currentUserId,
    milestones,
    sprints,
    skills,
    activeSkill,
    updateSubtasks,
    updateAC,
    canEditTask,
    statusError,
    conflictError,
    setConflictError,
    handleStatusChange,
    handleUpdateSubtasks,
    handleUpdateAC,
    handleUpdate,
    handleDelete,
  } = useTaskDetail(taskId, projectId, onClose);
  const panelRef = useRef<HTMLDivElement>(null);
  const [spawnOpen, setSpawnOpen] = useState(false);
  // Mobile mode: pin the panel to the bottom (sheet) instead of the right
  // (slide-over). Same content, same handlers — only the chrome changes.
  const { isMobile } = useViewport();

  // Close on Escape + J/K next/prev sibling navigation. Skip the J/K shortcut
  // when a text input or contenteditable has focus — otherwise typing the
  // letter J in a description would yank you to the next task.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { onClose(); return; }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) return;

      if ((e.key === 'j' || e.key === 'k') && siblings && onNavigate) {
        const idx = siblings.indexOf(taskId);
        if (idx === -1) return;
        const nextIdx = e.key === 'j'
          ? Math.min(idx + 1, siblings.length - 1)
          : Math.max(idx - 1, 0);
        if (nextIdx !== idx) {
          e.preventDefault();
          onNavigate(siblings[nextIdx]);
        }
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onClose, siblings, onNavigate, taskId]);

  // Close on click outside the panel — but ignore clicks inside any portaled
  // child (e.g. a centered <Modal> opened from a button in this panel). Without
  // this guard, opening a child modal would immediately close us.
  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (!panelRef.current) return;
      const target = e.target as Element | null;
      if (panelRef.current.contains(target as Node)) return;
      // Ignore clicks inside any other dialog or portal-mounted overlay.
      if (target?.closest('[role="dialog"]')) return;
      onClose();
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [onClose]);

  const confirm = useConfirm();
  const onDelete = async () => {
    const ok = await confirm({
      title: 'Delete this task?',
      body: 'This cannot be undone. Comments and history attached to the task will also be removed.',
      tone: 'danger',
      confirmLabel: 'Delete task',
    });
    handleDelete(ok);
  };

  return (
    <div className={cn(
      'fixed inset-0 z-50 animate-fade-in flex',
      // Mobile: anchor to bottom (sheet). Desktop: anchor to right
      // (slide-over). Both flex against the same backdrop.
      isMobile ? 'items-end' : 'justify-end',
    )}>
      {/* Backdrop — slightly stronger than before so the side panel reads as the focal point */}
      <div className="absolute inset-0 bg-gray-900/40 dark:bg-black/60 backdrop-blur-[2px]" />

      {/* Panel */}
      <div
        ref={panelRef}
        className={cn(
          'relative overflow-y-auto',
          'bg-surface',
          'shadow-pop dark:shadow-pop-dark',
          isMobile
            // Bottom-sheet: full width, capped at ~92dvh so a sliver of
            // the page underneath stays visible (helps orient the user
            // + tap-to-dismiss target). Safe-area padding keeps the
            // bottom of the content above the iPhone home indicator.
            ? cn(
                'w-full max-h-[92dvh] rounded-t-2xl',
                'border-t border-line',
                'pb-[env(safe-area-inset-bottom)]',
              )
            // Right slide-over (desktop)
            : 'w-full max-w-lg border-l border-line',
        )}
        style={{
          animation: isMobile
            ? 'sheetSlideUp 0.24s cubic-bezier(0.16, 1, 0.3, 1)'
            : 'slideIn 0.24s cubic-bezier(0.16, 1, 0.3, 1)',
        }}
      >
        {/* Mobile-only grabber — a Material-style indicator that the
            sheet can be dismissed. Tap-to-dismiss via the backdrop is
            still the primary close path; this is a visual affordance. */}
        {isMobile && (
          <div className="flex justify-center pt-2 pb-1 shrink-0">
            <span className="w-10 h-1 rounded-full bg-surface-muted" aria-hidden />
          </div>
        )}
        {isLoading ? (
          <div className="p-6 space-y-4">
            <div className="skeleton h-6 rounded w-2/3" />
            <div className="skeleton h-4 rounded w-1/3" />
            <div className="grid grid-cols-2 gap-4">
              <div className="skeleton h-10 rounded" />
              <div className="skeleton h-10 rounded" />
            </div>
            <div className="skeleton h-24 rounded" />
          </div>
        ) : !task ? (
          <div className="p-12 text-center text-content-secondary">Task not found.</div>
        ) : (
          <>
            {/* Sticky header */}
            <TaskDetailHeader
              projectId={projectId}
              taskId={taskId}
              onClose={onClose}
              onDelete={onDelete}
            />

            <TaskDetailBody
              task={task}
              taskId={taskId}
              projectId={projectId}
              members={members}
              currentUserId={currentUserId}
              milestones={milestones}
              sprints={sprints}
              skills={skills}
              activeSkill={activeSkill}
              updateSubtasks={updateSubtasks}
              updateAC={updateAC}
              canEditTask={canEditTask}
              statusError={statusError}
              conflictError={conflictError}
              setConflictError={setConflictError}
              siblings={siblings}
              onNavigate={onNavigate}
              onSpawn={() => setSpawnOpen(true)}
              handleStatusChange={handleStatusChange}
              handleUpdate={handleUpdate}
              handleUpdateSubtasks={handleUpdateSubtasks}
              handleUpdateAC={handleUpdateAC}
            />
          </>
        )}
      </div>

      {/* Spin-off subtask dialog — only mounted when the user clicks
          the Spawn button. Carries enough parent context for the hook
          to compose the right invalidation set on success. */}
      {task && (
        <SpawnSubtaskModal
          open={spawnOpen}
          onClose={() => setSpawnOpen(false)}
          parentTask={{ id: task.id, title: task.title, projectId }}
        />
      )}

      <style>{`
        @keyframes slideIn {
          from { transform: translateX(100%); }
          to   { transform: translateX(0); }
        }
        @keyframes sheetSlideUp {
          from { transform: translateY(100%); }
          to   { transform: translateY(0); }
        }
      `}</style>
    </div>
  );
}

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTask, useUpdateTask, useMoveTask, useDeleteTask, useUpdateSubtasks, useUpdateAcceptanceCriteria } from '@/hooks/useTasks';
import { useProjectMembers } from '@/hooks/useProjects';
import { useProjectSprints } from '@/hooks/useSprints';
import { useAgentSkills } from '@/hooks/useAgentSkills';
import { useHasAnyPermission } from '@/hooks/usePermission';
import { useAuth } from '@/hooks/useAuth';
import { getMilestones } from '@/api/milestones';
import type { ChecklistItem } from '@/api/tasks';

/**
 * Bundles the task-detail slide-over's data fetching, mutations and the
 * handlers that wire them together. Pulled out of TaskDetailModal so the
 * component body is presentational wiring. Behaviour is unchanged — the
 * queries, optimistic-lock payloads and error banners all live here.
 */
export function useTaskDetail(taskId: string, projectId: string, onClose: () => void) {
  const { data: task, isLoading } = useTask(taskId);
  const { data: members } = useProjectMembers(projectId);
  const { user: currentUser } = useAuth();
  const currentUserId = currentUser?.id ?? null;
  // Pull milestones for the project so the Milestone picker has options.
  // Gated to project members via the backend service; client/admin both
  // get the list they should see (clientVisible-filtered for clients).
  const { data: milestones } = useQuery({
    queryKey: ['milestones', projectId],
    queryFn: () => getMilestones(projectId),
    enabled: !!projectId,
  });
  // Sprints for the Sprint picker — the same project-scoped list the
  // full-page task view and the backlog use. Lets you re-sprint a task (or
  // send it back to the backlog) without leaving the board's quick-edit panel.
  const { data: sprints } = useProjectSprints(projectId);
  // The org's skill crew — for the "Agent skill" routing picker.
  const { data: skills } = useAgentSkills();
  const activeSkill = skills?.find((s) => s.id === task?.skillId);
  const updateTask = useUpdateTask();
  const moveTask = useMoveTask();
  const deleteTask = useDeleteTask();
  const updateSubtasks = useUpdateSubtasks();
  const updateAC = useUpdateAcceptanceCriteria();
  const canEditTask = useHasAnyPermission(['task.edit_any', 'task.edit_own']);
  // Surface server-side validation failures (e.g. Done-gate) inline near the
  // status picker. Cleared on every successful change.
  const [statusError, setStatusError] = useState<string | null>(null);

  const handleStatusChange = async (newStatus: string) => {
    if (!task || newStatus === task.status) return;
    setStatusError(null);
    try {
      await moveTask.mutateAsync({ id: taskId, status: newStatus });
    } catch (err: any) {
      // Common case: Done-gate rejection because acceptance criteria are
      // unchecked. The server returns a clear message; surface it inline.
      const msg = err?.response?.data?.error?.message ?? 'Failed to change status. Please try again.';
      setStatusError(msg);
    }
  };

  const handleUpdateSubtasks = (items: ChecklistItem[]) => {
    updateSubtasks.mutate({ taskId, items });
  };
  const handleUpdateAC = (items: ChecklistItem[]) => {
    updateAC.mutate({ taskId, items });
  };

  // 409-conflict banner state for optimistic locking (backend PR #128).
  // Cleared on successful update; populated when the server rejects
  // because someone else's edit landed between the user's read and
  // write.
  const [conflictError, setConflictError] = useState<string | null>(null);

  const handleUpdate = (data: Record<string, any>) => {
    setConflictError(null);
    // Optimistic locking: include the task's `updatedAt` we read on
    // load. Backend PR #128 refuses the write when the server has
    // moved on, returning 409 with a "refresh and reapply" message.
    // Passing the field is opt-in for older clients; we're opting
    // in here for every task save.
    const payload = task?.updatedAt
      ? { ...data, expectedUpdatedAt: task.updatedAt }
      : data;
    updateTask.mutate(
      { id: taskId, data: payload },
      {
        onError: (err: any) => {
          if (err?.response?.status === 409) {
            // Surface the backend message verbatim — it already
            // includes the "refresh" guidance + server timestamp.
            const msg = err?.response?.data?.error?.message
              ?? 'This task was edited by someone else. Refresh and reapply your changes.';
            setConflictError(msg);
          }
        },
      },
    );
  };

  const handleDelete = (confirmed: boolean) => {
    if (confirmed) deleteTask.mutate(taskId, { onSuccess: onClose });
  };

  return {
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
  };
}

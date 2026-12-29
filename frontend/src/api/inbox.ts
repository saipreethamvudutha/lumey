import api from './client';

/** One item in the attention lane — a question, an action to approve, or a review. */
export interface InboxItem {
  kind: 'clarification' | 'approval' | 'review';
  id: string;
  runId: string;
  taskId: string;
  taskNumber: number;
  taskTitle: string;
  priority: 'P0' | 'P1' | 'P2' | 'P3';
  projectId: string;
  projectName: string;
  projectSlug: string;
  agent: { id: string; name: string; ownerId: string | null };
  prompt: string;
  detail: string | null;
  action: string | null;
  waitingSince: string;
  /** Priority-weighted urgency the lane is ordered by (higher = attend sooner). */
  urgency: number;
}

/** Every item awaiting the current user, priority-weighted urgency first. */
export async function listInbox(): Promise<InboxItem[]> {
  const { data } = await api.get('/inbox');
  return data.data;
}

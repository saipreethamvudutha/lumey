import api from './client';

/** The chief-of-staff digest — org-level briefing of delivery + attention. */
export interface Digest {
  windowHours: number;
  runsSucceeded: number;
  runsFailed: number;
  runsCancelled: number;
  tasksCompleted: number;
  tokensSpent: number;
  activeAgents: number;
  pendingQuestions: number;
  pendingApprovals: number;
  awaitingReview: number;
  narrative: string;
  generatedAt: string;
}

export async function getDigest(hours = 24): Promise<Digest> {
  const { data } = await api.get('/digest', { params: { hours } });
  return data.data;
}

import api from './client';

/** ─── First-run setup readiness (theme D) ─── */

export type ReadinessStatus = 'ready' | 'warning' | 'blocked';

export interface ReadinessCheck {
  /** Stable id — key copy and fix links off this, never the prose. */
  id: 'model' | 'agent' | 'repo' | 'sandbox';
  label: string;
  status: ReadinessStatus;
  /** What is true right now. */
  detail: string;
  /** The next action, when there is one. */
  fix?: string;
}

export interface ReadinessReport {
  /** False when any check is `blocked` — warnings alone never block. */
  canRunAgents: boolean;
  checks: ReadinessCheck[];
}

export async function getSetupReadiness(): Promise<ReadinessReport> {
  const { data } = await api.get('/setup/readiness');
  return data.data;
}

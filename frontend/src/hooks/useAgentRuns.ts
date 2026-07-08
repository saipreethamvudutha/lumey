import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import * as runApi from '@/api/agentRuns';
import { getAgentPolicy } from '@/api/agentPolicy';

export function useTaskRuns(taskId: string) {
  return useQuery({
    queryKey: ['task-runs', taskId],
    queryFn: () => runApi.listTaskRuns(taskId),
    enabled: !!taskId,
  });
}

const TERMINAL_RUN_STATUSES = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED']);

export function useTaskRun(taskId: string, runId: string | null) {
  return useQuery({
    queryKey: ['task-run', taskId, runId],
    queryFn: () => runApi.getTaskRun(taskId, runId as string),
    enabled: !!taskId && !!runId,
    // Live-ness floor: surfaces showing a moving run (the board-side drawer
    // in particular) must not freeze on the 30s staleTime when the SSE
    // stream isn't mounted or drops — poll while the run can still change.
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status && TERMINAL_RUN_STATUSES.has(status) ? false : 5_000;
    },
  });
}

export function useStartTaskRun(taskId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => runApi.startTaskRun(taskId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['task-runs', taskId] }),
  });
}

export function useCancelTaskRun(taskId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (runId: string) => runApi.cancelTaskRun(taskId, runId),
    onSuccess: (_data, runId) => {
      qc.invalidateQueries({ queryKey: ['task-runs', taskId] });
      qc.invalidateQueries({ queryKey: ['task-run', taskId, runId] });
    },
  });
}

/** Roll back (discard) a finished/review-parked run's local work product. */
export function useRollbackTaskRun(taskId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (runId: string) => runApi.rollbackTaskRun(taskId, runId),
    onSuccess: (_data, runId) => {
      qc.invalidateQueries({ queryKey: ['task-runs', taskId] });
      qc.invalidateQueries({ queryKey: ['task-run', taskId, runId] });
      qc.invalidateQueries({ queryKey: ['inbox'] });
    },
  });
}

export function usePauseTaskRun(taskId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (runId: string) => runApi.pauseTaskRun(taskId, runId),
    onSuccess: (_data, runId) => {
      qc.invalidateQueries({ queryKey: ['task-runs', taskId] });
      qc.invalidateQueries({ queryKey: ['task-run', taskId, runId] });
    },
  });
}

export function useResumeTaskRun(taskId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (runId: string) => runApi.resumeTaskRun(taskId, runId),
    onSuccess: (_data, runId) => {
      qc.invalidateQueries({ queryKey: ['task-runs', taskId] });
      qc.invalidateQueries({ queryKey: ['task-run', taskId, runId] });
    },
  });
}

export function useRunClarifications(taskId: string, runId: string | null, opts: { enabled: boolean }) {
  return useQuery({
    queryKey: ['run-clarifications', taskId, runId],
    queryFn: () => runApi.listRunClarifications(taskId, runId as string),
    enabled: opts.enabled && !!taskId && !!runId,
  });
}

export function useAnswerClarification(taskId: string, runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { clarificationId: string; answer: string }) =>
      runApi.answerClarification(taskId, runId, vars.clarificationId, vars.answer),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['run-clarifications', taskId, runId] });
      qc.invalidateQueries({ queryKey: ['task-run', taskId, runId] });
      qc.invalidateQueries({ queryKey: ['task-runs', taskId] });
    },
  });
}

export function useRunApprovals(taskId: string, runId: string | null, opts: { enabled: boolean }) {
  return useQuery({
    queryKey: ['run-approvals', taskId, runId],
    queryFn: () => runApi.listRunApprovals(taskId, runId as string),
    enabled: opts.enabled && !!taskId && !!runId,
  });
}

export function useRunSdlc(taskId: string, runId: string | null, opts: { enabled: boolean }) {
  return useQuery({
    queryKey: ['run-sdlc', taskId, runId],
    queryFn: () => runApi.getRunSdlc(taskId, runId as string),
    enabled: opts.enabled && !!taskId && !!runId,
    // CI checks and PR state arrive via webhooks, which emit no run events —
    // poll while the PR is OPEN so the pipeline strip tracks reality.
    refetchInterval: (query) => (query.state.data?.pullRequest?.state === 'OPEN' ? 15_000 : false),
  });
}

export function useRunReceipt(taskId: string, runId: string | null, opts: { enabled: boolean }) {
  return useQuery({
    queryKey: ['run-receipt', taskId, runId],
    queryFn: () => runApi.getRunReceipt(taskId, runId as string),
    enabled: opts.enabled && !!taskId && !!runId,
  });
}

export function useRunTranscript(taskId: string, runId: string | null, opts: { enabled: boolean; live?: boolean }) {
  return useQuery({
    queryKey: ['run-transcript', taskId, runId],
    queryFn: () => runApi.getRunTranscript(taskId, runId as string),
    enabled: opts.enabled && !!taskId && !!runId,
    // Live mode: the loop persists the transcript every turn — poll so the
    // conversation can be WATCHED while the agent works (the SSE stream also
    // invalidates this key on every recorded step).
    refetchInterval: opts.live ? 4_000 : false,
  });
}

export function useAgentPolicy(agentId: string | null, opts: { enabled: boolean }) {
  return useQuery({
    queryKey: ['agent-policy', agentId],
    queryFn: () => getAgentPolicy(agentId as string),
    enabled: opts.enabled && !!agentId,
    staleTime: 60_000,
  });
}

export function useDecideRunApproval(taskId: string, runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { approvalId: string; approved: boolean; reason?: string }) =>
      runApi.decideRunApproval(taskId, runId, vars.approvalId, vars.approved, vars.reason),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['run-approvals', taskId, runId] });
      qc.invalidateQueries({ queryKey: ['task-run', taskId, runId] });
      qc.invalidateQueries({ queryKey: ['task-runs', taskId] });
    },
  });
}

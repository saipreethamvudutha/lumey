/**
 * Governance admin hooks (PR4): agent policy editing + version history, and
 * the receipt signing keyring. Query keys share the 'agent-policy' prefix
 * with useAgentPolicy (useAgentRuns.ts) so a PUT here refreshes the
 * "Governed by policy" panel on run cards too.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  getAgentPolicy,
  updateAgentPolicy,
  getAgentPolicyVersions,
  type AgentPolicyInput,
} from '@/api/agentPolicy';
import { listReceiptKeys, rotateReceiptKey } from '@/api/organization';

export function useEditableAgentPolicy(agentId: string | null) {
  return useQuery({
    queryKey: ['agent-policy', agentId],
    queryFn: () => getAgentPolicy(agentId as string),
    enabled: !!agentId,
  });
}

export function useUpdateAgentPolicy(agentId: string | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: AgentPolicyInput) => updateAgentPolicy(agentId as string, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['agent-policy', agentId] });
      void qc.invalidateQueries({ queryKey: ['agent-policy-versions', agentId] });
    },
  });
}

export function useAgentPolicyVersions(agentId: string | null) {
  return useQuery({
    queryKey: ['agent-policy-versions', agentId],
    queryFn: () => getAgentPolicyVersions(agentId as string),
    enabled: !!agentId,
  });
}

export function useReceiptKeys() {
  return useQuery({ queryKey: ['receipt-keys'], queryFn: listReceiptKeys });
}

export function useRotateReceiptKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: rotateReceiptKey,
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['receipt-keys'] }),
  });
}

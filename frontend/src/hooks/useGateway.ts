/** Gateway 2.0 hooks (PR6): policies CRUD + the flight recorder + rollup. */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  listRoutePolicies,
  createRoutePolicy,
  updateRoutePolicy,
  deleteRoutePolicy,
  listGatewayRequests,
  getGatewaySummary,
  type RoutePolicyInput,
} from '@/api/gateway';

export function useRoutePolicies() {
  return useQuery({ queryKey: ['gateway-policies'], queryFn: listRoutePolicies });
}

export function useCreateRoutePolicy() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: createRoutePolicy,
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['gateway-policies'] }),
  });
}

export function useUpdateRoutePolicy() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: Partial<RoutePolicyInput> }) => updateRoutePolicy(id, input),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['gateway-policies'] }),
  });
}

export function useDeleteRoutePolicy() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: deleteRoutePolicy,
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['gateway-policies'] }),
  });
}

export function useGatewayRequests(days = 7, limit = 50) {
  return useQuery({
    queryKey: ['gateway-requests', days, limit],
    queryFn: () => listGatewayRequests({ days, limit }),
    refetchInterval: 30_000,
  });
}

export function useGatewaySummary(days = 30) {
  return useQuery({
    queryKey: ['gateway-summary', days],
    queryFn: () => getGatewaySummary(days),
    refetchInterval: 30_000,
  });
}

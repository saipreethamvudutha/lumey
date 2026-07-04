import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  getMyOrganization,
  updateOrganization,
  listEntitlements,
  setEntitlement,
} from '@/api/organization';

/** The caller's org (name, slug, status, usage counts). */
export function useOrganization() {
  return useQuery({ queryKey: ['organization'], queryFn: getMyOrganization });
}

export function useUpdateOrganization() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: updateOrganization,
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['organization'] }),
  });
}

/** Effective module entitlements (SUPER_ADMIN — the API 403s others). */
export function useEntitlements(enabled = true) {
  return useQuery({ queryKey: ['org-entitlements'], queryFn: listEntitlements, enabled });
}

export function useSetEntitlement() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ moduleKey, enabled }: { moduleKey: string; enabled: boolean }) =>
      setEntitlement(moduleKey, enabled),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['org-entitlements'] }),
  });
}

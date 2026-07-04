import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { discoverSsoProvider } from '@/api/sso';
import {
  listIdentityProviders,
  createIdentityProvider,
  updateIdentityProvider,
  deleteIdentityProvider,
  type IdpInput,
} from '@/api/organization';

/** Login-page SSO discovery: email → the org's provider hint (or null). */
export function useSsoDiscover() {
  return useMutation({ mutationFn: discoverSsoProvider });
}

// ─── Admin: identity-provider CRUD (SUPER_ADMIN routes) ─────────────────────

export function useIdentityProviders() {
  return useQuery({ queryKey: ['identity-providers'], queryFn: listIdentityProviders });
}

export function useCreateIdp() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: createIdentityProvider,
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['identity-providers'] }),
  });
}

export function useUpdateIdp() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: IdpInput }) => updateIdentityProvider(id, input),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['identity-providers'] }),
  });
}

export function useDeleteIdp() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: deleteIdentityProvider,
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['identity-providers'] }),
  });
}

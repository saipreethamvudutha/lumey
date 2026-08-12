import { useQuery } from '@tanstack/react-query';
import { getSetupReadiness } from '@/api/setup';

/**
 * Provisioning changes when someone edits env or mints an agent — neither of
 * which this app can observe. A modest staleTime keeps the checklist honest
 * while someone is actively fixing things, without polling a static answer.
 */
export function useSetupReadiness() {
  return useQuery({
    queryKey: ['setup-readiness'],
    queryFn: getSetupReadiness,
    staleTime: 30_000,
  });
}

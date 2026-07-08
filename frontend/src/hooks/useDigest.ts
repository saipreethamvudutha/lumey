import { useQuery } from '@tanstack/react-query';
import { getDigest } from '@/api/digest';

/** The chief-of-staff briefing. Cached 5 min — it may involve a model call. */
export function useDigest(hours = 24) {
  return useQuery({
    queryKey: ['digest', hours],
    queryFn: () => getDigest(hours),
    staleTime: 5 * 60_000,
  });
}

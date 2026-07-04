import { useQuery } from '@tanstack/react-query';
import { getObservabilitySummary } from '@/api/observability';

/** Windowed runtime KPIs, refreshed every 30s while the page is open. */
export function useObservabilitySummary(days = 7) {
  return useQuery({
    queryKey: ['observability-summary', days],
    queryFn: () => getObservabilitySummary(days),
    refetchInterval: 30_000,
  });
}

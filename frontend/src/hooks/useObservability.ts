import { useQuery } from '@tanstack/react-query';
import { getObservabilitySummary, getConcurrencySnapshot } from '@/api/observability';

/** Windowed runtime KPIs, refreshed every 30s while the page is open. */
export function useObservabilitySummary(days = 7) {
  return useQuery({
    queryKey: ['observability-summary', days],
    queryFn: () => getObservabilitySummary(days),
    refetchInterval: 30_000,
  });
}

/** Live contention snapshot — per-project + provider pressure, right now.
 *  Polled every 5s so the "live" view actually moves under load. */
export function useConcurrencySnapshot() {
  return useQuery({
    queryKey: ['concurrency-snapshot'],
    queryFn: getConcurrencySnapshot,
    refetchInterval: 5_000,
  });
}

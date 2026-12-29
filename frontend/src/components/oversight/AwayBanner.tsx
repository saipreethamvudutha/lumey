import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Moon } from 'lucide-react';
import { Link } from 'react-router-dom';
import { getDigest } from '@/api/oversight';
import { plural } from './parts';

/** One line on the home pages. Shown only when agents really did something, or wait for someone. */
export function AwayBanner() {
  const { data } = useQuery({ queryKey: ['digest', 'all', null], queryFn: () => getDigest('all'), staleTime: 60_000 });
  const t = data?.totals;
  if (!t || (!t.runs && !t.moves && !t.waiting)) return null;
  const parts = [t.delivered && `${plural(t.delivered, 'piece')} of work finished`, t.failed && `${t.failed} failed`, t.moves && `${plural(t.moves, 'card')} moved`, t.waiting && `${t.waiting} waiting for a person`].filter(Boolean);
  return (
    <Link to="/away" className="flex items-center gap-3 rounded-xl border border-accent bg-accent-soft px-4 py-3 text-sm text-content hover:border-content">
      <Moon size={18} className="shrink-0 text-accent" />
      <span className="min-w-0 flex-1"><span className="font-semibold">While you were away: </span>{parts.join(', ') || `${plural(t.runs, 'run')} by your agents`}.</span>
      <span className="inline-flex shrink-0 items-center gap-1 font-medium text-accent">Read it<ArrowRight size={14} /></span>
    </Link>
  );
}

import { CheckCircle2, AlertTriangle, XCircle } from 'lucide-react';
import { useSetupReadiness } from '@/hooks/useSetupReadiness';
import type { ReadinessCheck, ReadinessStatus } from '@/api/setup';
import { cn } from '@/lib/cn';

/**
 * The first-run checklist: model → agent → repo → sandbox.
 *
 * Getting one agent to do one piece of work took several discoveries that
 * appeared in no onboarding path. Each item therefore says three things — what
 * is true, whether it blocks a run, and the specific next action — because a
 * checklist that only reports "not ready" has moved the problem rather than
 * solved it.
 *
 * The distinction between BLOCKED and WARNING is the design decision here.
 * Blocked means a run cannot start. A warning means it will start and something
 * is worth knowing (no repo → throwaway workspace; worktree sandbox → bash runs
 * on the host). Treating warnings as blockers would push a first-time evaluator
 * into GitHub setup before they had seen the product do anything, which is the
 * friction this exists to remove.
 *
 * It hides itself once everything is ready — an onboarding aid that never
 * leaves becomes furniture.
 */
const ICON: Record<ReadinessStatus, typeof CheckCircle2> = {
  ready: CheckCircle2,
  warning: AlertTriangle,
  blocked: XCircle,
};

const TONE: Record<ReadinessStatus, string> = {
  ready: 'text-emerald-600 dark:text-emerald-400',
  warning: 'text-amber-600 dark:text-amber-400',
  blocked: 'text-red-600 dark:text-red-400',
};

function ChecklistRow({ check }: { check: ReadinessCheck }) {
  const Icon = ICON[check.status];
  return (
    <li className="flex items-start gap-2.5 py-2">
      <Icon size={15} className={cn('mt-0.5 shrink-0', TONE[check.status])} aria-hidden />
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          <span className="text-xs font-semibold text-content-primary">{check.label}</span>
          {/* The status is carried in text, not colour alone — the icon is
              aria-hidden, so this is what a screen reader announces. */}
          <span className={cn('text-[10px] font-medium uppercase tracking-wide', TONE[check.status])}>
            {check.status === 'ready' ? 'ready' : check.status === 'warning' ? 'heads up' : 'blocked'}
          </span>
        </div>
        <p className="text-[11px] leading-relaxed text-content-secondary">{check.detail}</p>
        {check.fix && (
          <p className="mt-0.5 text-[11px] leading-relaxed text-content-secondary">
            <span className="font-medium text-content-primary">Fix: </span>
            {check.fix}
          </p>
        )}
      </div>
    </li>
  );
}

export function SetupChecklist({ className }: { className?: string }) {
  const { data, isLoading, isError } = useSetupReadiness();

  // Say nothing while loading, and say nothing if the check itself failed.
  // A broken readiness endpoint must not present as "your setup is broken" —
  // that would be the checklist inventing a diagnosis it does not have.
  if (isLoading || isError || !data) return null;

  const needsAttention = data.checks.filter((c) => c.status !== 'ready');
  if (needsAttention.length === 0) return null;

  return (
    <section
      aria-label="Setup checklist"
      className={cn('rounded-lg border border-border-subtle bg-surface-raised p-3', className)}
    >
      <header className="mb-1">
        <h2 className="text-xs font-semibold text-content-primary">
          {data.canRunAgents ? 'Agents can run — a few things worth knowing' : 'Finish setup to run your first agent'}
        </h2>
        <p className="text-[11px] text-content-secondary">
          {data.canRunAgents
            ? 'Nothing here blocks a run.'
            : 'Each blocked item stops a run from starting.'}
        </p>
      </header>
      <ul className="divide-y divide-border-subtle">
        {needsAttention.map((c) => (
          <ChecklistRow key={c.id} check={c} />
        ))}
      </ul>
    </section>
  );
}

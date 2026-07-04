import { cn } from '@/lib/cn';

/**
 * The Lumey wordmark — "Lumey" in the product sans (Inter), tight tracking. Kept
 * as text (not an image) so it stays crisp, themeable, and accessible. Optional
 * "by Exargen" endorsement for lockups where the relationship should read.
 */
export function LumeyWordmark({
  endorsed = false,
  className,
}: {
  endorsed?: boolean;
  className?: string;
}) {
  return (
    <span className={cn('inline-flex items-baseline gap-1.5 leading-none', className)}>
      <span className="text-[17px] font-semibold tracking-[-0.02em] text-content">Lumey</span>
      {endorsed && (
        <span className="text-[11px] font-medium tracking-tight text-content-muted">
          by <span className="text-accent">Exargen</span>
        </span>
      )}
    </span>
  );
}

import { cn } from '@/lib/cn';

/**
 * The Lumey wordmark — "Lumey" in the product sans (Inter), tight tracking. Kept
 * as text (not an image) so it stays crisp, themeable, and accessible.
 */
export function LumeyWordmark({ className }: { className?: string }) {
  return (
    <span className={cn('inline-flex items-baseline gap-1.5 leading-none', className)}>
      <span className="text-[17px] font-semibold tracking-[-0.02em] text-content">Lumey</span>
    </span>
  );
}

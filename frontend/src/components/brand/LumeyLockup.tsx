import { cn } from '@/lib/cn';
import { LumeyMark } from './LumeyMark';
import { LumeyWordmark } from './LumeyWordmark';

/**
 * The full Lumey lockup — mark + wordmark. The one place shell, login, and marketing surfaces should reach
 * for the brand, so spacing + proportions stay consistent everywhere.
 */
export function LumeyLockup({
  markSize = 30,
  stacked = false,
  className,
}: {
  markSize?: number;
  stacked?: boolean;
  className?: string;
}) {
  if (stacked) {
    return (
      <span className={cn('inline-flex flex-col items-center gap-2', className)}>
        <LumeyMark size={markSize} />
        <LumeyWordmark />
      </span>
    );
  }
  return (
    <span className={cn('inline-flex items-center gap-2.5', className)}>
      <LumeyMark size={markSize} />
      <LumeyWordmark />
    </span>
  );
}

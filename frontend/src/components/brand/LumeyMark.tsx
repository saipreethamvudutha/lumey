import { useId } from 'react';
import { cn } from '@/lib/cn';

/**
 * The Lumey mark — an `L` built from a folded ribbon (inherited from Exargen's
 * ribbon DNA) with a lens/spark node for clarity + intelligence. A single
 * silhouette in both themes; only the surrounding surface changes, never the
 * shape. Cobalt gradient with a lighter fold face for depth.
 *
 * Sizing is font-like: pass `size` (px) — the mark is a square that scales
 * crisply from a 16px favicon to a hero lockup.
 */
export function LumeyMark({ size = 28, className }: { size?: number; className?: string }) {
  // Unique gradient ids per instance so multiple marks on a page don't collide.
  const uid = useId().replace(/:/g, '');
  const gMain = `lm-main-${uid}`;
  const gFold = `lm-fold-${uid}`;
  const gSpark = `lm-spark-${uid}`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      fill="none"
      role="img"
      aria-label="Lumey"
      className={cn('shrink-0', className)}
    >
      <defs>
        <linearGradient id={gMain} x1="10" y1="6" x2="34" y2="42" gradientUnits="userSpaceOnUse">
          <stop stopColor="#3B82F6" />
          <stop offset="0.55" stopColor="#2563EB" />
          <stop offset="1" stopColor="#1D4ED8" />
        </linearGradient>
        <linearGradient id={gFold} x1="12" y1="30" x2="40" y2="44" gradientUnits="userSpaceOnUse">
          <stop stopColor="#93C0FB" />
          <stop offset="1" stopColor="#3B82F6" />
        </linearGradient>
        <radialGradient id={gSpark} cx="0.5" cy="0.5" r="0.5">
          <stop stopColor="#F8FBFF" />
          <stop offset="0.55" stopColor="#DCEBFF" />
          <stop offset="1" stopColor="#93C0FB" />
        </radialGradient>
      </defs>

      {/* Rounded-square backing gives the mark presence on any surface. */}
      <rect x="2" y="2" width="44" height="44" rx="13" fill={`url(#${gMain})`} />

      {/* The vertical stroke of the L (a soft ribbon column). */}
      <rect x="15" y="11" width="8.2" height="21" rx="4.1" fill="#FFFFFF" fillOpacity="0.96" />
      {/* The foot of the L — the ribbon folds forward into a lighter face. */}
      <path
        d="M15 30.5c0-2.3 1.9-4.1 4.1-4.1h11.4c2.3 0 4.1 1.9 4.1 4.1 0 2.3-1.9 4.1-4.1 4.1H19.1c-2.3 0-4.1-1.9-4.1-4.1Z"
        fill={`url(#${gFold})`}
      />
      <path
        d="M15 30.5c0-2.3 1.9-4.1 4.1-4.1h11.4c2.3 0 4.1 1.9 4.1 4.1"
        stroke="#FFFFFF"
        strokeOpacity="0.5"
        strokeWidth="1"
        strokeLinecap="round"
      />

      {/* Lens / spark — a four-point star nested in the crook of the L. */}
      <path
        d="M31.8 12.2c.15 2.4.9 3.15 3.3 3.3-2.4.15-3.15.9-3.3 3.3-.15-2.4-.9-3.15-3.3-3.3 2.4-.15 3.15-.9 3.3-3.3Z"
        fill={`url(#${gSpark})`}
      />
    </svg>
  );
}

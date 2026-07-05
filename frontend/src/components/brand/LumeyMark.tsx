import { useId } from 'react';
import { cn } from '@/lib/cn';

/**
 * The Lumey mark — per the brand board's "logo mark construction":
 * Exargen's ribbon DNA, shaped into an **L** for Lumey, with a **lens**
 * (a soft circular node holding a four-point star) that represents clarity,
 * intelligence, and impact, plus a small floating spark above it.
 *
 * It is a freestanding silhouette (no badge square) — identical in both
 * themes; only the surface behind it changes. Cobalt gradient runs deep at
 * the top of the stem to electric at the foot, with a translucent fold face
 * on the corner for the ribbon read.
 *
 * Sizing is font-like: pass `size` (px) — crisp from 16px favicon to hero.
 */
export function LumeyMark({ size = 28, className }: { size?: number; className?: string }) {
  // Unique gradient ids per instance so multiple marks on a page don't collide.
  const uid = useId().replace(/:/g, '');
  const gRibbon = `lm-ribbon-${uid}`;
  const gFold = `lm-fold-${uid}`;
  const gLens = `lm-lens-${uid}`;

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
        <linearGradient id={gRibbon} x1="12" y1="4" x2="34" y2="44" gradientUnits="userSpaceOnUse">
          <stop stopColor="#1D4ED8" />
          <stop offset="0.5" stopColor="#2563EB" />
          <stop offset="1" stopColor="#60A5FA" />
        </linearGradient>
        <linearGradient id={gFold} x1="14" y1="30" x2="30" y2="46" gradientUnits="userSpaceOnUse">
          <stop stopColor="#BFDBFE" stopOpacity="0.9" />
          <stop offset="1" stopColor="#3B82F6" stopOpacity="0" />
        </linearGradient>
        <radialGradient id={gLens} cx="0.42" cy="0.38" r="0.62">
          <stop stopColor="#EFF6FF" />
          <stop offset="0.55" stopColor="#BFDBFE" />
          <stop offset="1" stopColor="#3B82F6" />
        </radialGradient>
      </defs>

      {/* The ribbon L — one continuous stroke, rounded like folded tape. */}
      <path
        d="M13 8 L13 29 Q13 40 24 40 L36 40"
        stroke={`url(#${gRibbon})`}
        strokeWidth="13.5"
        strokeLinecap="round"
        fill="none"
      />
      {/* Fold face: a translucent sheen across the corner sells the ribbon. */}
      <path
        d="M7 26 Q7 40 22 41 L22 46.5 Q6.5 46 6.4 29 Z"
        fill={`url(#${gFold})`}
        opacity="0.55"
      />

      {/* The lens — a luminous node seated in the crook of the L… */}
      <circle cx="33" cy="30" r="11.5" fill={`url(#${gLens})`} fillOpacity="0.95" />
      {/* …holding a white four-point star (concave sides = a lens flare). */}
      <path
        d="M33 21.5 Q33.9 29.1 41.5 30 Q33.9 30.9 33 38.5 Q32.1 30.9 24.5 30 Q32.1 29.1 33 21.5 Z"
        fill="#FFFFFF"
        fillOpacity="0.97"
      />

      {/* The floating spark above the lens. */}
      <path
        d="M26 8.5 Q26.4 11.6 29.5 12 Q26.4 12.4 26 15.5 Q25.6 12.4 22.5 12 Q25.6 11.6 26 8.5 Z"
        fill="#2563EB"
      />
    </svg>
  );
}

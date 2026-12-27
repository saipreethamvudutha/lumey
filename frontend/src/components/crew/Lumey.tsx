/**
 * The Lumeys, drawn as SVG. One face, ten bodies.
 *
 * `state` always comes from the server's view of the agent's own runs. This file never
 * decides what an agent is doing; it only shows it.
 */
import { useId, type ReactNode } from 'react';
import type { AgentState } from '@/api/crew';
import { useUIStore } from '@/stores/uiStore';
import { cn } from '@/lib/cn';
import './lumeys.css';

export const STATE_LABEL: Record<AgentState, string> = {
  idle: 'Ready', thinking: 'Thinking', working: 'Working', collaborating: 'Collaborating', blocked: 'Needs help',
  reviewing: 'Reviewing', completed: 'Finished', failed: 'Failed', sleeping: 'Resting', waiting: 'Waiting',
};
export const STATE_COLOR: Record<AgentState, string> = {
  idle: '#22a06b', thinking: '#3b82f6', working: '#3b82f6', collaborating: '#8b5cf6', blocked: '#e08a00',
  reviewing: '#0e9aa7', completed: '#22a06b', failed: '#dc4c4c', sleeping: '#8391a7', waiting: '#8391a7',
};

const INK = '#161d33';
const GLOW = '#f4f8ff';

/** Where each body keeps its face, and how wide it is. */
interface Body {
  readonly face: { x: number; y: number; w: number; h: number; r: number };
  /** Drawn behind and in front of the face plate. `c` main colour, `d` darker, `l` lighter. */
  readonly back: (c: string, d: string, l: string) => ReactNode;
  readonly front?: (c: string, d: string, l: string) => ReactNode;
  readonly floats?: boolean;
  readonly eyes?: 'round' | 'calm' | 'lens' | 'wink';
  readonly tool: (c: string, d: string) => ReactNode;
}

const BODIES: Record<string, Body> = {
  // A round robot with a planning ring and little mitts.
  bloop: {
    face: { x: 36, y: 46, w: 48, h: 30, r: 14 },
    back: (c, d, l) => (<>
      <path d="M60 22v-9" stroke={d} strokeWidth="4" strokeLinecap="round" /><circle className="lm-light" cx="60" cy="11" r="5" fill="#ffd166" />
      <ellipse cx="42" cy="104" rx="9" ry="5" fill={d} /><ellipse cx="78" cy="104" rx="9" ry="5" fill={d} />
      <circle cx="60" cy="62" r="41" fill={c} /><path d="M31 41a37 37 0 0 1 28-16" stroke={l} strokeWidth="6" strokeLinecap="round" fill="none" />
    </>),
    front: (_c, d, l) => (<><g className="lm-arm-l"><circle cx="18" cy="74" r="9" fill={d} /></g><g className="lm-arm-r"><circle cx="102" cy="74" r="9" fill={d} /></g><rect x="50" y="86" width="20" height="8" rx="4" fill={l} /></>),
    tool: () => (<><path d="M4 0v26" stroke="#8a6a3f" strokeWidth="3" strokeLinecap="round" /><path d="M5 1h18l-5 6 5 6H5z" fill="#ffd166" /></>),
  },
  // Square shoulders, ears like angle brackets, a curly-brace tail.
  byte: {
    face: { x: 32, y: 44, w: 56, h: 30, r: 9 },
    back: (c, d, l) => (<>
      <path className="lm-tail" d="M93 92c14 0 6-12 12-15-6-3 2-15-10-15" stroke={d} strokeWidth="5" strokeLinecap="round" fill="none" />
      <path d="M43 33 29 20 43 8" stroke={c} strokeWidth="11" strokeLinecap="round" strokeLinejoin="round" fill="none" /><path d="M77 33 91 20 77 8" stroke={c} strokeWidth="11" strokeLinecap="round" strokeLinejoin="round" fill="none" />
      <rect x="34" y="96" width="16" height="12" rx="5" fill={d} /><rect x="70" y="96" width="16" height="12" rx="5" fill={d} />
      <rect x="22" y="30" width="76" height="72" rx="17" fill={c} /><path d="M32 38h26" stroke={l} strokeWidth="5" strokeLinecap="round" />
    </>),
    front: (_c, d, l) => (<><path d="M48 84l-6 5 6 5M72 84l6 5-6 5M63 82l-6 14" stroke={l} strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" fill="none" /><g className="lm-arm-l"><rect x="12" y="70" width="13" height="18" rx="6.5" fill={d} /></g><g className="lm-arm-r"><rect x="95" y="70" width="13" height="18" rx="6.5" fill={d} /></g></>),
    tool: () => (<><rect x="0" y="6" width="34" height="19" rx="4" fill="#2b3557" /><path className="lm-keys" d="M5 12h4M12 12h4M19 12h4M26 12h3M5 18h4M12 18h10M26 18h3" stroke="#cfd9ff" strokeWidth="3" strokeLinecap="round" /></>),
  },
  // Torn into slices that do not quite line up; one ear bent, one eye half shut.
  glitch: {
    face: { x: 34, y: 45, w: 54, h: 28, r: 8 }, eyes: 'wink',
    back: (c, d, l) => (<>
      <path d="M30 40 22 10l26 18zM90 38l12-20-8-6-22 16z" fill={c} /><path d="M31 31l-3-11 10 8z" fill={d} />
      <path d="M38 98l-3 12h14l1-12zM70 98l1 12h14l-3-12z" fill={d} />
      <path d="M30 26h62a8 8 0 0 1 8 8v7H22v-7a8 8 0 0 1 8-8z" fill={c} /><g className="lm-slip"><rect x="15" y="41" width="80" height="21" fill={c} /><rect x="7" y="46" width="6" height="6" fill={l} /></g>
      <rect x="26" y="62" width="80" height="18" fill={c} /><rect x="109" y="70" width="6" height="6" fill={d} /><path d="M20 80h77v13a8 8 0 0 1-8 8H28a8 8 0 0 1-8-8z" fill={c} /><path d="M30 33h22" stroke={l} strokeWidth="5" strokeLinecap="round" />
    </>),
    front: (_c, d) => <path d="M34 88h9M49 88h16M71 88h5" stroke={d} strokeWidth="4" strokeLinecap="round" />,
    tool: (_c, d) => (<><circle cx="13" cy="13" r="11" fill="#dff3ff" fillOpacity=".85" stroke="#51607f" strokeWidth="3.5" /><path d="M21 21l9 9" stroke="#51607f" strokeWidth="5" strokeLinecap="round" /><g className="lm-bug"><ellipse cx="13" cy="13" rx="3.5" ry="4.5" fill={d} /><path d="M7 10l3 2M7 16l3-1M19 10l-3 2M19 16l-3-1" stroke={d} strokeWidth="1.6" /></g></>),
  },
  // A soft rice cake with a flower.
  mochi: {
    face: { x: 35, y: 52, w: 50, h: 28, r: 14 },
    back: (c, d, l) => (<>
      <path d="M60 26c30 0 46 25 46 51 0 20-13 28-46 28s-46-8-46-28c0-26 16-51 46-51z" fill={c} /><path d="M17 88c8 12 78 12 86 0-2 12-14 17-43 17s-41-5-43-17z" fill={d} opacity=".55" /><path d="M31 48c5-7 11-11 18-12" stroke={l} strokeWidth="6" strokeLinecap="round" fill="none" />
      <g className="lm-flower" transform="translate(80 25)"><g fill="#fff"><circle cy="-8" r="6.5" /><circle cx="7.6" cy="-2.5" r="6.5" /><circle cx="4.7" cy="6.5" r="6.5" /><circle cx="-4.7" cy="6.5" r="6.5" /><circle cx="-7.6" cy="-2.5" r="6.5" /></g><circle r="5" fill="#ffd166" /></g>
    </>),
    front: () => (<><ellipse cx="28" cy="78" rx="6" ry="4" fill="#ff8fb8" /><ellipse cx="92" cy="78" rx="6" ry="4" fill="#ff8fb8" /></>),
    tool: (_c, d) => (<><path d="M25 1 12 16" stroke="#a9743f" strokeWidth="5" strokeLinecap="round" /><path d="M13 13c-6 0-6 7-12 10 7 4 17 1 17-6z" fill={d} /></>),
  },
  // A drop of light inside two orbits. No feet: it floats.
  quark: {
    face: { x: 39, y: 45, w: 42, h: 27, r: 13 }, floats: true,
    back: (c, d, l) => (<>
      <g fill="none" stroke={d} strokeWidth="3.5"><path d="M15 73C5 60 28 40 60 40" opacity=".7" /><path d="M105 73c10-13-13-33-45-33" opacity=".7" /></g>
      <path d="M60 14c5 11 31 22 31 46a31 31 0 0 1-62 0c0-24 26-35 31-46z" fill={c} /><path d="M39 47c3-6 7-10 12-14" stroke={l} strokeWidth="5" strokeLinecap="round" fill="none" />
    </>),
    front: (_c, d) => (<><path d="M15 73c10 14 80 14 90 0" fill="none" stroke={d} strokeWidth="4" strokeLinecap="round" /><circle className="lm-electron" cx="60" cy="83.500" r="5.500" fill="#ffd166" /></>),
    tool: (c) => (<><path d="M9 1h10M11 1v9L2 25c-1 3 1 5 4 5h16c3 0 5-2 4-5L17 10V1" fill="#e9fbff" stroke="#51607f" strokeWidth="2.500" strokeLinejoin="round" /><path d="M6.500 20h15l3 6c.5 1-.5 2-1.500 2H5c-1 0-2-1-1.500-2z" fill={c} /><circle className="lm-bubble" cx="14" cy="17" r="2" fill={c} /></>),
  },
  // A shield that grew a helmet.
  bonk: {
    face: { x: 33, y: 45, w: 54, h: 24, r: 7 },
    back: (c, d, l) => (<>
      <path d="M52 21c-3-15 19-15 16 0l-3 8H55z" fill="#ffd166" />
      <ellipse cx="45" cy="108" rx="9" ry="4.500" fill={d} /><ellipse cx="75" cy="108" rx="9" ry="4.500" fill={d} />
      <path d="M60 22c14 9 28 10 40 9 3 36-6 63-40 78-34-15-43-42-40-78 12 1 26 0 40-9z" fill={c} /><path d="M60 22c14 9 28 10 40 9 3 36-6 63-40 78z" fill={d} opacity=".32" />
      <path d="M28 40c6 0 13-1 19-4" stroke={l} strokeWidth="5" strokeLinecap="round" fill="none" />
    </>),
    front: (_c, d, l) => (<><path d="M50 84l7 7 14-14" stroke={l} strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" fill="none" /><g className="lm-arm-l"><rect x="8" y="62" width="14" height="20" rx="5" fill={d} /></g><g className="lm-arm-r"><rect x="98" y="62" width="14" height="20" rx="5" fill={d} /></g></>),
    tool: () => (<><path d="M5 13V9a8 8 0 0 1 16 0v4" stroke="#51607f" strokeWidth="4" fill="none" /><rect x="1" y="12" width="24" height="17" rx="4" fill="#ffd166" /><circle cx="13" cy="20" r="3" fill="#7a5a16" /></>),
  },
  // Leaning into the wind, with a bolt for a crest.
  zip: {
    face: { x: 42, y: 43, w: 50, h: 26, r: 12 },
    back: (c, d, l) => (<>
      <g className="lm-wind" stroke={l} strokeWidth="4" strokeLinecap="round"><path d="M4 52h14M1 68h12M7 84h10" /></g>
      <path d="M68 25 55 11h13L62-1l22 17H71l8 9z" fill="#ffc53d" />
      <path d="M36 98l-8 11h16l4-11zM64 98l-2 11h16l-1-11z" fill={d} />
      <path d="M54 24h34c15 0 22 11 19 24L98 84c-3 11-10 17-21 17H38c-14 0-20-10-17-22l9-37c3-11 11-18 24-18z" fill={c} /><path d="M43 35c4-4 8-5 14-5" stroke={l} strokeWidth="5" strokeLinecap="round" />
    </>),
    front: (_c, _d, l) => <path d="M34 79h26M31 88h16" stroke={l} strokeWidth="4" strokeLinecap="round" />,
    tool: () => (<g className="lm-gear"><path d="M13 0h4l1 4 4 2 4-2 3 3-2 4 2 4 4 1v4l-4 1-2 4 2 4-3 3-4-2-4 2-1 4h-4l-1-4-4-2-4 2-3-3 2-4-2-4-4-1v-4l4-1 2-4-2-4 3-3 4 2 4-2z" transform="scale(.86)" fill="#7b8bab" /><circle cx="12.900" cy="14.500" r="5" fill="#dfe7f7" /></g>),
  },
  // A small plug: two prongs up, cable out.
  pip: {
    face: { x: 38, y: 55, w: 44, h: 25, r: 11 },
    back: (c, d, l) => (<>
      <path className="lm-tail" d="M84 98c16 6 22-6 14-14-7-7 2-18 14-12" stroke={d} strokeWidth="5" strokeLinecap="round" fill="none" />
      <rect x="42" y="16" width="9" height="24" rx="4" fill="#c4cede" /><rect x="69" y="16" width="9" height="24" rx="4" fill="#c4cede" />
      <path d="M34 38h52c4 0 6 3 6 6v32c0 17-11 28-32 28S28 93 28 76V44c0-3 2-6 6-6z" fill={c} /><path d="M37 47h18" stroke={l} strokeWidth="5" strokeLinecap="round" />
    </>),
    front: (_c, d) => (<><circle className="lm-light" cx="52" cy="92" r="3.500" fill="#fff" /><circle className="lm-light lm-d1" cx="60" cy="92" r="3.500" fill="#fff" /><circle className="lm-light lm-d2" cx="68" cy="92" r="3.500" fill="#fff" /><g className="lm-arm-l"><circle cx="24" cy="80" r="7" fill={d} /></g></>),
    tool: (c) => (<><rect x="0" y="4" width="11" height="20" rx="4" fill="#51607f" /><rect x="22" y="4" width="11" height="20" rx="4" fill="#51607f" /><path className="lm-flow" d="M11 14h11" stroke={c} strokeWidth="4" strokeDasharray="3 3" /></>),
  },
  // A spotted beetle with one large lens.
  dotty: {
    face: { x: 34, y: 42, w: 52, h: 30, r: 14 }, eyes: 'lens',
    back: (c, d, l) => (<>
      <g stroke={d} strokeWidth="4" strokeLinecap="round" fill="none"><path d="M46 26C42 16 36 12 28 12M74 26c4-10 10-14 18-14" /></g><circle cx="27" cy="12" r="4.500" fill={d} /><circle cx="93" cy="12" r="4.500" fill={d} />
      <g stroke={d} strokeWidth="5" strokeLinecap="round"><path d="M20 70l-9 5M20 84l-8 8M100 70l9 5M100 84l8 8" /></g>
      <path d="M60 24c27 0 43 18 43 43 0 24-18 41-43 41S17 91 17 67c0-25 16-43 43-43z" fill={c} /><path d="M60 78v30" stroke={d} strokeWidth="3" /><path d="M31 45c4-7 9-11 16-13" stroke={l} strokeWidth="5" strokeLinecap="round" fill="none" />
    </>),
    front: (_c, d) => (<g fill={d}><circle cx="35" cy="84" r="6" /><circle cx="49" cy="96" r="4.500" /><circle cx="85" cy="84" r="6" /><circle cx="71" cy="96" r="4.500" /></g>),
    tool: () => (<><rect x="1" y="3" width="24" height="28" rx="4" fill="#fffaf0" stroke="#8a6a3f" strokeWidth="2.500" /><rect x="8" y="0" width="10" height="6" rx="2" fill="#8a6a3f" /><path className="lm-ticks" d="M6 12l2 2 3-4M6 21l2 2 3-4" stroke="#22a06b" strokeWidth="2.500" fill="none" strokeLinecap="round" /><path d="M14 13h7M14 22h7" stroke="#c0a67c" strokeWidth="2.500" strokeLinecap="round" /></>),
  },
  // A warm bowl with steam for hair.
  miso: {
    face: { x: 36, y: 58, w: 48, h: 25, r: 12 }, eyes: 'calm',
    back: (c, d, l) => (<>
      <g className="lm-steam" stroke={l} strokeWidth="5" strokeLinecap="round" fill="none"><path d="M44 40c-7-8 6-11 0-20" /><path d="M61 38c-8-10 7-14 0-26" /><path d="M78 40c-7-8 6-11 0-20" /></g>
      <rect x="42" y="100" width="36" height="9" rx="4" fill={d} /><path d="M14 50h92c0 32-14 53-46 53S14 82 14 50z" fill={c} /><ellipse cx="60" cy="50" rx="46" ry="9" fill={d} /><ellipse cx="60" cy="50" rx="38" ry="5.500" fill={l} />
    </>),
    front: (_c, _d, l) => <path d="M27 88c4 5 8 8 13 10" stroke={l} strokeWidth="4" strokeLinecap="round" fill="none" />,
    tool: (_c, d) => (<><path d="M17 6C12 2 6 2 0 4v21c6-2 12-2 17 2 5-4 11-4 17-2V4c-6-2-12-2-17 2z" fill="#fffaf0" stroke={d} strokeWidth="2.500" strokeLinejoin="round" /><path d="M17 6v21" stroke={d} strokeWidth="2" /><path className="lm-page" d="M17 6c4-4 9-4 13-3v20c-4-1-9-1-13 4z" fill="#ece3ff" /></>),
  },
};

function mix(hex: string, to: number, amount: number): string {
  const n = parseInt(hex.slice(1), 16);
  const ch = (s: number) => Math.round(((n >> s) & 255) * (1 - amount) + to * amount);
  return `rgb(${ch(16)} ${ch(8)} ${ch(0)})`;
}

function Eyes({ state, style, face }: { state: AgentState; style: NonNullable<Body['eyes']>; face: Body['face'] }) {
  const cy = face.y + face.h / 2 - 1.5;
  const mid = face.x + face.w / 2;
  const gap = Math.min(13, face.w / 4);
  const [l, r] = [mid - gap, mid + gap];
  const line = { stroke: GLOW, strokeWidth: 3.2, strokeLinecap: 'round' as const, fill: 'none' };
  const mouthY = face.y + face.h - 7;

  if (state === 'sleeping') return <g {...line}><path d={`M${l - 5} ${cy}q5 4 10 0M${r - 5} ${cy}q5 4 10 0`} /></g>;
  if (state === 'completed') return <g {...line}><path d={`M${l - 5} ${cy + 2}q5-8 10 0M${r - 5} ${cy + 2}q5-8 10 0`} /><path d={`M${mid - 6} ${mouthY - 2}q6 8 12 0z`} fill={GLOW} strokeWidth="2" strokeLinejoin="round" /></g>;

  const worried = state === 'failed';
  const puzzled = state === 'blocked';
  const focused = state === 'reviewing' || state === 'working';
  const ry = style === 'calm' ? 3.2 : focused ? 4 : 5.2;
  return (
    <>
      <g className="lm-eyes" fill={GLOW}>
        <ellipse cx={l} cy={cy} rx="4.2" ry={ry} />
        {style === 'wink' && !worried && !puzzled ? <path d={`M${r - 5} ${cy + 1}q5-5 10 0`} {...line} /> : <ellipse cx={r} cy={cy} rx={style === 'lens' ? 6 : 4.2} ry={style === 'lens' ? 6 : ry} />}
        {style === 'lens' && <circle cx={r} cy={cy} r="9" fill="none" stroke="#ffd166" strokeWidth="2.6" />}
      </g>
      {worried && <g {...line} strokeWidth="2.6"><path d={`M${l - 6} ${cy - 7}l9-4M${r + 6} ${cy - 7}l-9-4`} /></g>}
      {puzzled && <g {...line} strokeWidth="2.6"><path d={`M${l - 5} ${cy - 8}h9M${r - 5} ${cy - 9}q5-4 10 0`} /></g>}
      <path className="lm-mouth" {...line} strokeWidth="2.4" d={worried ? `M${mid - 4} ${mouthY + 1}q4-4 8 0` : puzzled ? `M${mid - 3} ${mouthY}h6` : state === 'thinking' ? `M${mid - 1} ${mouthY}h3` : `M${mid - 4} ${mouthY - 1}q4 4 8 0`} />
    </>
  );
}

/** Small signs around the body that say what the state is without reading. */
function Signs({ state, color }: { state: AgentState; color: string }) {
  switch (state) {
    case 'thinking': return <g className="lm-dots" fill={color}><circle cx="101" cy="26" r="3.500" /><circle cx="110" cy="17" r="4.500" /><circle cx="121" cy="7" r="6" /></g>;
    case 'blocked': return <g className="lm-ask"><circle cx="112" cy="16" r="13" fill="#ffb020" /><path d="M107.500 13a4.500 4.500 0 1 1 6.500 4c-1.500 1-2 1.500-2 3M112 24v.2" stroke="#402a00" strokeWidth="3" strokeLinecap="round" fill="none" /></g>;
    case 'failed': return <path className="lm-drop" d="M106 30c4 6 6 8 6 12a6 6 0 0 1-12 0c0-4 2-6 6-12z" fill="#7cc4ff" />;
    case 'completed': return <g className="lm-sparks" fill="#ffc53d"><path d="M12 22l2.500 6 6 2.500-6 2.500-2.500 6-2.500-6-6-2.500 6-2.500z" /><path d="M110 12l2 5 5 2-5 2-2 5-2-5-5-2 5-2z" /><path d="M116 60l1.500 4 4 1.500-4 1.500-1.500 4-1.500-4-4-1.500 4-1.500z" /></g>;
    case 'sleeping': return <g className="lm-zzz" stroke="#8391a7" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" fill="none"><path d="M98 30h8l-8 9h8" /><path d="M110 12h10l-10 11h10" /></g>;
    case 'collaborating': return <g className="lm-talk"><path d="M98 6h22a6 6 0 0 1 6 6v9a6 6 0 0 1-6 6h-12l-8 7v-7h-2a6 6 0 0 1-6-6v-9a6 6 0 0 1 6-6z" fill={color} /><g fill="#fff"><circle cx="102" cy="16.500" r="2.500" /><circle cx="109" cy="16.500" r="2.500" /><circle cx="116" cy="16.500" r="2.500" /></g></g>;
    case 'reviewing': return <g className="lm-scan"><circle cx="104" cy="82" r="13" fill="#dff3ff" fillOpacity=".55" stroke="#51607f" strokeWidth="4" /><path d="M113 92l10 11" stroke="#51607f" strokeWidth="6" strokeLinecap="round" /></g>;
    case 'waiting': return <g className="lm-wait" transform="translate(110 18)"><circle r="11" fill="none" stroke="#8391a7" strokeWidth="3.500" /><path d="M0-6v6l4 3" stroke="#8391a7" strokeWidth="3" strokeLinecap="round" fill="none" /></g>;
    default: return null;
  }
}

export interface LumeyProps {
  character: string;
  color: string;
  name: string;
  state?: AgentState;
  size?: number;
  className?: string;
  /** Leave out of the accessibility tree when the name and state are written next to it. */
  decorative?: boolean;
}

export function Lumey({ character, color, name, state = 'idle', size = 96, className, decorative }: LumeyProps) {
  const display = useUIStore((s) => s.agentDisplay);
  const id = useId();
  const label = decorative ? { 'aria-hidden': true } : { role: 'img', 'aria-label': `${name}: ${STATE_LABEL[state]}` };

  if (display === 'minimal') {
    const s = Math.min(size, 48);
    return (
      <span {...label} className={cn('relative inline-flex shrink-0 items-center justify-center rounded-lg font-semibold text-white', className)} style={{ width: s, height: s, background: mix(color, 0, 0.3), fontSize: s * 0.42 }}>
        {name.slice(0, 1).toUpperCase()}
        <span className="absolute -bottom-0.5 -right-0.5 rounded-full border-2 border-surface" style={{ width: s * 0.32, height: s * 0.32, background: STATE_COLOR[state] }} />
      </span>
    );
  }

  const body = BODIES[character] ?? BODIES.byte;
  const [d, l] = [mix(color, 0, 0.28), mix(color, 255, 0.45)];
  const f = body.face;
  return (
    <svg {...label} viewBox="-8 -10 142 132" width={size} height={size * (132 / 142)} className={cn('lm shrink-0', display === 'still' && 'lm-still', className)} data-state={state} data-floats={body.floats || undefined}>
      <defs><clipPath id={id}><rect x={f.x} y={f.y} width={f.w} height={f.h} rx={f.r} /></clipPath></defs>
      <ellipse className="lm-shadow" cx="60" cy="112" rx="34" ry="5" fill="#0b1220" opacity=".16" />
      <g className="lm-body">
        {body.back(color, d, l)}
        <rect x={f.x} y={f.y} width={f.w} height={f.h} rx={f.r} fill={INK} />
        <g clipPath={`url(#${id})`}><Eyes state={state} style={body.eyes ?? 'round'} face={f} /></g>
        {body.front?.(color, d, l)}
      </g>
      {state === 'working' && <g transform="translate(94 78)"><g className="lm-tool">{body.tool(color, d)}</g></g>}
      <Signs state={state} color={color} />
    </svg>
  );
}

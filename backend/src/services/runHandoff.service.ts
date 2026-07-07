/**
 * The handoff packet — the structured "what a reviewer needs to know" an agent
 * leaves when it hands a run back to a human (at AWAITING_REVIEW).
 *
 * The raw transcript and the step trace answer *what the agent did*; the handoff
 * answers *what the human should do now*: the substance of the change, the
 * assumptions worth double-checking, anything the agent needs to proceed, and the
 * single most useful next action. It's synthesised by the runtime from the run's
 * own final answer + transcript (see the native adapter's handoff synthesizer),
 * so a reviewer opens the drawer to a crisp brief instead of scrolling raw turns.
 *
 * One row per run, upserted — a re-graded/rerun hand-off overwrites the last.
 */
import prisma from '../config/database';

/** The structured packet, as the synthesizer produces and the API returns it. */
export interface HandoffPacket {
  /** Prose: the substance of the work delivered. */
  readonly whatChanged: string;
  /** Open questions / assumptions the reviewer should check. */
  readonly unsure: string[];
  /** What the agent needs from a human to proceed or merge. */
  readonly needs: string[];
  /** The single most useful next step. */
  readonly nextAction: string;
}

/** Cap list lengths + text so a runaway synthesis can't bloat a row. */
const MAX_ITEMS = 8;
const MAX_ITEM_LEN = 500;
const MAX_PROSE_LEN = 4_000;

function clampList(items: readonly string[] | undefined): string[] {
  if (!items) return [];
  return items
    .map((s) => String(s).trim())
    .filter(Boolean)
    .slice(0, MAX_ITEMS)
    .map((s) => (s.length > MAX_ITEM_LEN ? s.slice(0, MAX_ITEM_LEN) : s));
}

function clampProse(s: string | undefined, fallback: string): string {
  const v = (s ?? '').trim() || fallback;
  return v.length > MAX_PROSE_LEN ? v.slice(0, MAX_PROSE_LEN) : v;
}

/** Persist (upsert) a run's handoff packet, sanitising lengths first. */
export async function saveHandoff(runId: string, packet: HandoffPacket) {
  const data = {
    whatChanged: clampProse(packet.whatChanged, 'No summary provided.'),
    unsure: clampList(packet.unsure),
    needs: clampList(packet.needs),
    nextAction: clampProse(packet.nextAction, 'Review the changes.'),
  };
  return prisma.runHandoff.upsert({
    where: { runId },
    create: { runId, ...data },
    update: data,
  });
}

/** Read a run's handoff packet, or null if none was synthesised. */
export async function getHandoff(runId: string) {
  return prisma.runHandoff.findUnique({ where: { runId } });
}

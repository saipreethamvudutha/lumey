/** Keeps what people correct in agents' work, word for word, so a skill can be suggested from it. */
import prisma from '../config/database';
import { logger } from '../lib/logger';

export type CorrectionSource = 'changes_requested' | 'line_comment' | 'handed_back' | 'refused';

export interface CorrectionPlace {
  organizationId: string;
  taskId: string;
  missionId: string | null;
  link: string;
}

export const onMission = (m: { id: string; organizationId: string; taskId: string }): CorrectionPlace => ({ organizationId: m.organizationId, taskId: m.taskId, missionId: m.id, link: `/missions/${m.id}` });

/** Never fails the action it belongs to. */
export async function recordCorrections(place: CorrectionPlace, authorId: string, source: CorrectionSource, items: readonly { agentId: string; text: string }[]): Promise<void> {
  const rows = items.filter((i) => i.text.trim());
  if (!rows.length) return;
  try {
    await prisma.agentCorrection.createMany({ data: rows.map((i) => ({ ...place, authorId, source, agentId: i.agentId, text: i.text.trim().slice(0, 4_000) })) });
  } catch (err) {
    logger.warn({ err }, '[corrections] could not keep a correction');
  }
}

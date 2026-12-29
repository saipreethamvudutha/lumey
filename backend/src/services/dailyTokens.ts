/** How much of its daily limit an agent has left. Missions have limits of their own and do not count. */
import prisma from '../config/database';

export async function dailyTokensLeft(agentId: string, limit: number | null): Promise<number> {
  if (limit == null) return Infinity;
  const since = new Date(Date.now() - 86_400_000);
  const runs = await prisma.agentRun.findMany({ where: { agentId, missionStepId: null, updatedAt: { gte: since } }, select: { id: true, totalTokens: true, createdAt: true } });
  // A run writes its total only when it ends, while each model request is logged as it happens. Take the higher.
  const asked = runs.length
    ? await prisma.modelRequestLog.aggregate({ where: { runId: { in: runs.map((r) => r.id) }, createdAt: { gte: since } }, _sum: { inputTokens: true, outputTokens: true } })
    : null;
  const live = (asked?._sum.inputTokens ?? 0) + (asked?._sum.outputTokens ?? 0);
  const ended = runs.filter((r) => r.createdAt >= since).reduce((n, r) => n + r.totalTokens, 0);
  return Math.max(0, limit - Math.max(live, ended));
}

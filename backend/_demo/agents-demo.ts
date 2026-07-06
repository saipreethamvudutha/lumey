import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();
(async () => {
  const taskId = 'b916327b-0b11-4d39-88a5-7e4f6175eda0';
  const primary = await prisma.user.findFirst({ where: { userType: 'AGENT' } });
  if (!primary) { console.log('no agent'); await prisma.$disconnect(); return; }
  let second = await prisma.user.findFirst({ where: { email: 'qa-agent@lumey.in' } });
  if (!second) {
    second = await prisma.user.create({ data: { email: 'qa-agent@lumey.in', name: 'QA Agent', role: primary.role, userType: 'AGENT', passwordHash: primary.passwordHash, isActive: true } });
  }
  // QA agent's run is OLD (3h ago) so the primary RUNNING run stays "latest".
  const has2nd = await prisma.agentRun.findFirst({ where: { taskId, agentId: second.id } });
  if (!has2nd) {
    await prisma.agentRun.create({ data: { taskId, agentId: second.id, status: 'SUCCEEDED', model: 'qwen2.5-coder:14b', createdAt: new Date(Date.now() - 3*3600_000), startedAt: new Date(Date.now() - 3*3600_000), endedAt: new Date(Date.now() - 2.5*3600_000) } });
  } else {
    await prisma.agentRun.update({ where: { id: has2nd.id }, data: { createdAt: new Date(Date.now() - 3*3600_000) } });
  }
  // Primary run: newest + RUNNING → LIVE, 12m34s, claude.
  const latest = await prisma.agentRun.findFirst({ where: { taskId, agentId: primary.id }, orderBy: { createdAt: 'desc' }, select: { id: true } });
  if (latest) await prisma.agentRun.update({ where: { id: latest.id }, data: { status: 'RUNNING', createdAt: new Date(), startedAt: new Date(Date.now() - 12*60_000 - 34_000), endedAt: null, model: 'claude-opus-4-8' } });
  const distinct = await prisma.agentRun.groupBy({ by: ['agentId'], where: { taskId } });
  console.log(JSON.stringify({ distinctOnTask: distinct.length }));
  await prisma.$disconnect();
})();

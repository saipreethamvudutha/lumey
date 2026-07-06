import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();
(async () => {
  const t = await prisma.task.findUnique({ where: { id: '5e06b6b2-f05c-4d17-b164-42004369abed' }, select: { projectId: true } });
  console.log(t?.projectId);
  await prisma.$disconnect();
})();

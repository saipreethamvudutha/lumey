import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();
(async () => {
  const agent = await prisma.user.findFirst({ where: { userType: 'AGENT' }, select: { id: true, name: true } });
  const task = await prisma.task.findFirst({
    orderBy: { createdAt: 'desc' },
    select: { id: true, title: true, taskNumber: true, project: { select: { name: true } } },
  });
  console.log(JSON.stringify({ agent, task }));
  await prisma.$disconnect();
})();

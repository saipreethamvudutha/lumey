/**
 * Seed an ORPHANED paused run: a run that a now-dead process left PAUSED, with a
 * durable transcript and a stale lease. This is the exact state a server restart
 * leaves behind. We then restart the backend to prove boot recovery LEAVES it
 * paused (instead of failing it), and that a human resume re-enqueues it.
 */
import prisma from '../src/config/database';

const RUN = '225de44c-bfbf-41f5-8080-d09b2474e872'; // has a stored transcript

(async () => {
  await prisma.agentRun.update({
    where: { id: RUN },
    data: {
      status: 'PAUSED',
      claimedBy: 'dead-worker-1',
      claimedAt: new Date('2026-07-03T00:00:00Z'),
      leaseExpiresAt: new Date('2026-07-03T00:01:00Z'), // long expired
    },
  });
  const r = await prisma.agentRun.findUnique({
    where: { id: RUN },
    select: { status: true, claimedBy: true, leaseExpiresAt: true, transcript: { select: { turns: true } } },
  });
  console.log('seeded orphaned PAUSED run:', JSON.stringify(r));
  await prisma.$disconnect();
})();

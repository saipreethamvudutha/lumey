/**
 * Live proof of the durable job queue. This is a SEPARATE process from the
 * backend: it only ENQUEUES a run (startRun → persists QUEUED). The backend's
 * worker pool (another process entirely) claims it from the queue and executes
 * it. We poll the run's status + lease to watch the hand-off happen.
 */
import prisma from '../src/config/database';
import { startRun } from '../src/modules/agent-runtime/runOrchestrator';

const AGENT = '8577c494-4034-44d4-a11c-f81d125aeac7';
const TASK = '5e06b6b2-f05c-4d17-b164-42004369abed';

const stamp = () => new Date().toISOString().slice(11, 23);

(async () => {
  console.log(`[${stamp()}] enqueue → startRun (reference adapter)`);
  const run = await startRun({ taskId: TASK, agentId: AGENT, adapterId: 'reference' });
  console.log(`[${stamp()}] startRun returned run ${run.id.slice(0, 8)} status=${run.status} (submission only — NOT executed here)`);

  let last = '';
  for (let i = 0; i < 40; i++) {
    const r = await prisma.agentRun.findUnique({
      where: { id: run.id },
      select: { status: true, claimedBy: true, attempts: true, leaseExpiresAt: true },
    });
    if (!r) break;
    const line = `status=${r.status} claimedBy=${r.claimedBy ?? '—'} attempts=${r.attempts} lease=${r.leaseExpiresAt ? 'held' : '—'}`;
    if (line !== last) {
      console.log(`[${stamp()}] ${line}`);
      last = line;
    }
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'AWAITING_REVIEW'].includes(r.status)) break;
    await new Promise((res) => setTimeout(res, 300));
  }
  await prisma.$disconnect();
})();

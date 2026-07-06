/**
 * Part B: a human resumes the orphaned paused run. resumeRun (durable path)
 * re-enqueues it (PAUSED→QUEUED, lease cleared); the backend's worker pool — a
 * SEPARATE process — then claims it, rehydrates the loop from the stored
 * transcript, and continues (transitioning RUNNING). Without a live model the
 * continuation then fails at the model call, which is expected here — the point
 * is that the re-drive executed end to end up to the model boundary.
 */
import prisma from '../src/config/database';
import { resumeRun } from '../src/modules/agent-runtime/runOrchestrator';

const RUN = '225de44c-bfbf-41f5-8080-d09b2474e872';
const stamp = () => new Date().toISOString().slice(11, 23);

(async () => {
  console.log(`[${stamp()}] human clicks Resume → resumeRun (not inflight here → durable path)`);
  await resumeRun(RUN);

  let last = '';
  for (let i = 0; i < 30; i++) {
    const r = await prisma.agentRun.findUnique({
      where: { id: RUN },
      select: { status: true, claimedBy: true, attempts: true, error: true },
    });
    const line = `status=${r?.status} claimedBy=${r?.claimedBy ?? '—'} attempts=${r?.attempts}${r?.error ? ` error="${r.error.slice(0, 48)}"` : ''}`;
    if (line !== last) { console.log(`[${stamp()}] ${line}`); last = line; }
    if (r && ['SUCCEEDED', 'FAILED', 'CANCELLED', 'AWAITING_REVIEW'].includes(r.status)) break;
    await new Promise((res) => setTimeout(res, 300));
  }
  await prisma.$disconnect();
})();

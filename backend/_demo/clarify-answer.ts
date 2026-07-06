/**
 * Part B: a human answers the orphaned clarification. answerClarification (durable
 * path) folds the answer into the stored transcript as the ask_human tool result
 * and re-enqueues the run (AWAITING_INPUT→QUEUED); the worker pool then reclaims
 * and rehydrates it. Proves the durable clarification-resume orchestration live.
 */
import prisma from '../src/config/database';
import { answerClarification } from '../src/modules/agent-runtime/runOrchestrator';
import { getTranscript } from '../src/services/runTranscript.service';

const RUN = '225de44c-bfbf-41f5-8080-d09b2474e872';
const stamp = () => new Date().toISOString().slice(11, 23);

(async () => {
  const admin = await prisma.user.findFirst({ where: { userType: 'HUMAN' }, select: { id: true } });
  const clar = await prisma.runClarificationRequest.findFirst({ where: { runId: RUN, status: 'PENDING' }, select: { id: true } });
  if (!clar) { console.log('no pending clarification'); return; }

  console.log(`[${stamp()}] human answers clarification (not inflight here → durable path)`);
  await answerClarification({ clarificationId: clar.id, answer: 'Use the Postgres read replica.', userId: admin!.id });

  const t = await getTranscript(RUN);
  const lastTwo = t!.messages.slice(-2).map((m) => `${m.role}${m.name ? `/${m.name}` : ''}: ${m.content.slice(0, 40)}`);
  console.log(`[${stamp()}] transcript now ends with the injected answer:`);
  lastTwo.forEach((l) => console.log(`           ${l}`));

  let last = '';
  for (let i = 0; i < 30; i++) {
    const r = await prisma.agentRun.findUnique({ where: { id: RUN }, select: { status: true, claimedBy: true, attempts: true } });
    const line = `status=${r?.status} claimedBy=${r?.claimedBy ?? '—'} attempts=${r?.attempts}`;
    if (line !== last) { console.log(`[${stamp()}] ${line}`); last = line; }
    if (r && ['SUCCEEDED', 'FAILED', 'CANCELLED', 'AWAITING_REVIEW'].includes(r.status)) break;
    await new Promise((res) => setTimeout(res, 300));
  }
  await prisma.$disconnect();
})();

/**
 * Seed an ORPHANED clarification-park run: AWAITING_INPUT, a PENDING clarification,
 * a transcript ending in an assistant `ask_human` call, and a stale lease — the
 * exact state a restart leaves behind. We then restart the backend to prove boot
 * recovery LEAVES it (it has a pending clarification), and that answering it folds
 * the answer into the transcript and re-enqueues it.
 */
import prisma from '../src/config/database';
import { saveTranscript } from '../src/services/runTranscript.service';
import { createClarification } from '../src/services/runClarification.service';

const RUN = '225de44c-bfbf-41f5-8080-d09b2474e872';

(async () => {
  const run = await prisma.agentRun.findUnique({ where: { id: RUN }, select: { taskId: true } });

  // Transcript ends with the assistant turn that made the ask_human call (no tool
  // result yet) — exactly where the loop persists before parking.
  await saveTranscript(RUN, {
    messages: [
      { role: 'user', content: 'Build a sales analytics dashboard.' },
      { role: 'assistant', content: 'Which database should the dashboard read from?', toolCalls: [
        { id: 'ask1', name: 'ask_human', arguments: '{"question":"Which database should the dashboard read from?"}' },
      ] },
    ],
    turns: 1,
    revisions: 0,
    usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
  });

  // Clean any old clarifications, then create a fresh PENDING one.
  await prisma.runClarificationRequest.deleteMany({ where: { runId: RUN } });
  const clar = await createClarification({ runId: RUN, taskId: run!.taskId, question: 'Which database should the dashboard read from?' });

  await prisma.agentRun.update({
    where: { id: RUN },
    data: {
      status: 'AWAITING_INPUT',
      claimedBy: 'dead-worker-1',
      claimedAt: new Date('2026-07-03T00:00:00Z'),
      leaseExpiresAt: new Date('2026-07-03T00:01:00Z'),
    },
  });

  console.log(JSON.stringify({ run: RUN, clarificationId: clar.id, status: 'AWAITING_INPUT (PENDING clarification, stale lease)' }));
  await prisma.$disconnect();
})();

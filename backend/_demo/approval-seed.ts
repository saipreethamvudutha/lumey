/**
 * Seed an ORPHANED approval-park run: AWAITING_INPUT, a PENDING approval on a
 * single gated call (open_pr), a transcript ending in that call (no result yet),
 * and a stale lease — the state a restart leaves. We restart the backend to prove
 * boot recovery now LEAVES it (only RUNNING is failed), then decide it.
 */
import prisma from '../src/config/database';
import { saveTranscript } from '../src/services/runTranscript.service';
import { createApproval } from '../src/services/runApproval.service';

const RUN = '225de44c-bfbf-41f5-8080-d09b2474e872';

(async () => {
  const run = await prisma.agentRun.findUnique({ where: { id: RUN }, select: { taskId: true } });

  await saveTranscript(RUN, {
    messages: [
      { role: 'user', content: 'Implement the dashboard and open a PR.' },
      { role: 'assistant', content: 'The work is done and committed — opening the pull request now.', toolCalls: [
        { id: 'pr1', name: 'open_pr', arguments: '{"title":"Add sales analytics dashboard"}' },
      ] },
    ],
    turns: 4,
    revisions: 0,
    usage: { inputTokens: 3000, outputTokens: 600, totalTokens: 3600 },
  });

  await prisma.runApprovalRequest.deleteMany({ where: { runId: RUN } });
  const appr = await createApproval({ runId: RUN, taskId: run!.taskId, action: 'open_pr', summary: 'Open a PR: Add sales analytics dashboard' });

  await prisma.agentRun.update({
    where: { id: RUN },
    data: {
      status: 'AWAITING_INPUT',
      claimedBy: 'dead-worker-1',
      claimedAt: new Date('2026-07-03T00:00:00Z'),
      leaseExpiresAt: new Date('2026-07-03T00:01:00Z'),
    },
  });

  console.log(JSON.stringify({ run: RUN, approvalId: appr.id, action: 'open_pr', status: 'AWAITING_INPUT (PENDING approval, stale lease)' }));
  await prisma.$disconnect();
})();

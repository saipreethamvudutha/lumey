/**
 * Part B: a human approves the orphaned gated action. decideApproval (durable
 * path) verifies the run parked on exactly this single gated call, records the
 * decision, and re-enqueues (AWAITING_INPUT→QUEUED); the worker pool then reclaims
 * and rehydrates it — the loop runs the approved tool before continuing. Proves
 * the durable approval-resume orchestration live.
 */
import prisma from '../src/config/database';
import { decideApproval } from '../src/modules/agent-runtime/runOrchestrator';

const RUN = '225de44c-bfbf-41f5-8080-d09b2474e872';
const stamp = () => new Date().toISOString().slice(11, 23);

(async () => {
  const admin = await prisma.user.findFirst({ where: { userType: 'HUMAN' }, select: { id: true } });
  const appr = await prisma.runApprovalRequest.findFirst({ where: { runId: RUN, status: 'PENDING' }, select: { id: true } });
  if (!appr) { console.log('no pending approval'); return; }

  console.log(`[${stamp()}] human APPROVES the gated action (not inflight here → durable path)`);
  await decideApproval({ approvalId: appr.id, approved: true, userId: admin!.id });

  let last = '';
  for (let i = 0; i < 30; i++) {
    const r = await prisma.agentRun.findUnique({ where: { id: RUN }, select: { status: true, claimedBy: true, attempts: true } });
    const a = await prisma.runApprovalRequest.findUnique({ where: { id: appr.id }, select: { status: true } });
    const line = `run=${r?.status} claimedBy=${r?.claimedBy ?? '—'} attempts=${r?.attempts} approval=${a?.status}`;
    if (line !== last) { console.log(`[${stamp()}] ${line}`); last = line; }
    if (r && ['SUCCEEDED', 'FAILED', 'CANCELLED', 'AWAITING_REVIEW'].includes(r.status)) break;
    await new Promise((res) => setTimeout(res, 300));
  }
  await prisma.$disconnect();
})();

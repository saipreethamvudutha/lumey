import prisma from '../src/config/database';
import { issueRunReceipt } from '../src/services/runReceipt.service';

async function main() {
  const receipt = await prisma.runReceipt.findFirst({ orderBy: { issuedAt: 'asc' }, select: { runId: true, kid: true, algo: true } });
  if (!receipt) { console.log('no receipts in dev DB'); return; }
  console.log('before:', receipt);
  const updated = await issueRunReceipt(receipt.runId);
  console.log('after :', { runId: updated?.runId, kid: updated?.kid, algo: updated?.algo, digest: updated?.digest.slice(0, 16) + '…' });
  const run = await prisma.agentRun.findUnique({ where: { id: receipt.runId }, select: { taskId: true } });
  console.log('taskId:', run?.taskId);
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });

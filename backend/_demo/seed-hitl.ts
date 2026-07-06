import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();

const TASK = '5e06b6b2-f05c-4d17-b164-42004369abed';
const AGENT = '8577c494-4034-44d4-a11c-f81d125aeac7';

async function steps(runId: string, items: [string, string, string][]) {
  let seq = 1;
  for (const [type, title, detail] of items) {
    await prisma.runStep.create({ data: { runId, seq: seq++, type: type as never, title, detail } });
  }
}

(async () => {
  // Idempotent: clear prior demo fixtures on this task.
  await prisma.agentRun.deleteMany({ where: { taskId: TASK, summary: { contains: '[demo]' } } });

  // Run A — parked on a CLARIFICATION (P2.1)
  const a = await prisma.agentRun.create({
    data: { taskId: TASK, agentId: AGENT, adapterId: 'native', status: 'AWAITING_INPUT',
      model: 'qwen2.5-coder:14b', startedAt: new Date(), summary: '[demo] Awaiting human input on the date library.' },
  });
  await steps(a.id, [
    ['PLAN', 'Plan the dashboard data layer', 'Read the existing analytics module and the BountiPOS sales schema.'],
    ['TOOL_CALL', 'read_file', 'src/analytics/sales.ts — found two date helpers in use.'],
    ['EDIT', 'write_file', 'src/analytics/salesDashboard.ts — scaffolded the aggregation.'],
    ['TOOL_CALL', 'ask_human', 'Which date library should the dashboard standardise on?'],
  ]);
  await prisma.runClarificationRequest.create({
    data: { runId: a.id, status: 'PENDING',
      question: 'The codebase mixes `date-fns` (in analytics) and `dayjs` (in the UI). Which should the new sales dashboard standardise on? I want to avoid pulling in both.' },
  });

  // Run B — parked on an APPROVAL before open_pr (P2.2)
  const b = await prisma.agentRun.create({
    data: { taskId: TASK, agentId: AGENT, adapterId: 'native', status: 'AWAITING_INPUT',
      model: 'qwen2.5-coder:14b', startedAt: new Date(), summary: '[demo] Awaiting approval to open the PR.' },
  });
  await steps(b.id, [
    ['PLAN', 'Implement CSV export for the sales report', 'Add a streamed CSV endpoint + a download button.'],
    ['EDIT', 'write_file', 'src/analytics/export.ts — streamed CSV writer.'],
    ['TEST', 'run_tests', '12 passed, 0 failed — export covered.'],
    ['COMMAND', 'git_commit', 'feat(analytics): CSV export for the sales report'],
    ['REVIEW_REQUEST', 'Approval requested: open_pr', 'open_pr: Add CSV export to the sales report'],
  ]);
  await prisma.runApprovalRequest.create({
    data: { runId: b.id, action: 'open_pr', status: 'PENDING',
      summary: 'open_pr: Add CSV export to the sales report',
      detail: 'Opens a PR against BountiPOS main: 1 file changed (src/analytics/export.ts), tests green.' },
  });

  console.log(JSON.stringify({ taskId: TASK, runA: a.id, runB: b.id }));
  await prisma.$disconnect();
})();

import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();
const TASK = '5e06b6b2-f05c-4d17-b164-42004369abed';
const AGENT = '8577c494-4034-44d4-a11c-f81d125aeac7';
(async () => {
  // restrictive policy: read-only-ish allowlist (no bash), token + step caps
  await prisma.agentPolicy.upsert({
    where: { userId: AGENT },
    create: { userId: AGENT, allowedTools: ['read_file','write_file','edit_file','list_dir','grep','run_tests','git_commit','open_pr','ask_human'], maxRunTokens: 60000, maxRunSteps: 18, model: 'qwen2.5-coder:14b' },
    update: { allowedTools: ['read_file','write_file','edit_file','list_dir','grep','run_tests','git_commit','open_pr','ask_human'], maxRunTokens: 60000, maxRunSteps: 18, model: 'qwen2.5-coder:14b' },
  });
  // a run where the agent tried a denied tool (bash) and got blocked
  await prisma.agentRun.deleteMany({ where: { taskId: TASK, summary: { contains: '[demo-policy]' } } });
  const run = await prisma.agentRun.create({ data: { taskId: TASK, agentId: AGENT, adapterId: 'native', status: 'AWAITING_REVIEW', model: 'qwen2.5-coder:14b', startedAt: new Date(Date.now()-90000), endedAt: new Date(), inputTokens: 9000, outputTokens: 2400, totalTokens: 11400, summary: '[demo-policy] Worked within policy; a disallowed tool was blocked.' } });
  let seq=1;
  for (const [type,title,detail] of [
    ['PLAN','Inspect the report module','Read the analytics files.'],
    ['TOOL_CALL','read_file','src/analytics/sales.ts'],
    ['TOOL_CALL','Blocked by policy: bash','Blocked by agent policy: "bash" is not in this agent\'s allowed tools. Use a permitted tool or stop and request review.'],
    ['EDIT','write_file','src/analytics/salesDashboard.ts'],
    ['REVIEW_REQUEST','Request review','Implemented within the permitted toolset.'],
  ] as [string,string,string][]) { await prisma.runStep.create({ data: { runId: run.id, seq: seq++, type: type as never, title, detail } }); }
  console.log(JSON.stringify({ runId: run.id }));
  await prisma.$disconnect();
})();

import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();
const TASK = '5e06b6b2-f05c-4d17-b164-42004369abed';
const AGENT = '8577c494-4034-44d4-a11c-f81d125aeac7';

(async () => {
  await prisma.agentRun.deleteMany({ where: { taskId: TASK, summary: { contains: '[demo-sdlc]' } } });

  const run = await prisma.agentRun.create({
    data: { taskId: TASK, agentId: AGENT, adapterId: 'native', status: 'AWAITING_REVIEW',
      model: 'qwen2.5-coder:14b', startedAt: new Date(Date.now()-252000), endedAt: new Date(), inputTokens: 18432, outputTokens: 5120, totalTokens: 23552, summary: '[demo-sdlc] PR opened; CI running — awaiting human review.' },
  });
  const branch = `lumey/run-${run.id}`;
  let seq = 1;
  for (const [type, title, detail] of [
    ['PLAN', 'Add CSV export to the sales report', 'Streamed CSV endpoint + a download button.'],
    ['EDIT', 'write_file', 'src/analytics/export.ts'],
    ['TEST', 'run_tests', '12 passed, 0 failed'],
    ['COMMAND', 'git_commit', 'feat(analytics): CSV export for the sales report'],
    ['REVIEW_REQUEST', 'open_pr', 'Opened PR #142 for the run branch'],
  ] as [string,string,string][]) {
    await prisma.runStep.create({ data: { runId: run.id, seq: seq++, type: type as never, title, detail } });
  }

  // commits
  await prisma.runCommit.createMany({ data: [
    { runId: run.id, sha: '9f3a1c4e8b27d50a1f6e2', message: 'feat(analytics): scaffold CSV writer', branch },
    { runId: run.id, sha: 'b2c77ad19e4f0c3a8d51b', message: 'feat(analytics): CSV export for the sales report', branch },
  ]});

  // PR
  const pr = await prisma.runPullRequest.create({
    data: { runId: run.id, externalId: 'Exargen-AI/bountipos#142', number: 142,
      url: 'https://github.com/Exargen-AI/bountipos/pull/142',
      title: 'Add CSV export to the sales report', branch, baseBranch: 'main', state: 'OPEN' },
  });

  // checks: one passing, one running, one failed
  await prisma.runCheck.createMany({ data: [
    { runPullRequestId: pr.id, externalId: 'bountipos#check#1', name: 'unit tests', status: 'COMPLETED', conclusion: 'SUCCESS', url: 'https://github.com/x', completedAt: new Date() },
    { runPullRequestId: pr.id, externalId: 'bountipos#check#2', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS', url: 'https://github.com/x', completedAt: new Date() },
    { runPullRequestId: pr.id, externalId: 'bountipos#check#3', name: 'build', status: 'IN_PROGRESS', conclusion: null, url: 'https://github.com/x' },
    { runPullRequestId: pr.id, externalId: 'bountipos#check#4', name: 'e2e', status: 'COMPLETED', conclusion: 'FAILURE', url: 'https://github.com/x', completedAt: new Date() },
  ]});

  console.log(JSON.stringify({ runId: run.id }));
  await prisma.$disconnect();
})();

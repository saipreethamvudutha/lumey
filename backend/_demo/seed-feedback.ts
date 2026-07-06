import prisma from '../src/config/database';

async function main() {
  const run = await prisma.agentRun.findFirst({ where: { status: 'AWAITING_REVIEW' }, select: { id: true } });
  if (!run) { console.log(JSON.stringify({ error: 'no AWAITING_REVIEW run' })); return; }
  await prisma.runPullRequest.upsert({
    where: { externalId: 'exargen/bountipos#42' },
    create: {
      runId: run.id, externalId: 'exargen/bountipos#42', number: 42,
      url: 'https://github.com/exargen/bountipos/pull/42',
      title: 'Offline transaction queue', branch: 'lumey/run-x', baseBranch: 'main', state: 'OPEN',
    },
    update: { runId: run.id },
  });
  const t = await prisma.runTranscript.findUnique({ where: { runId: run.id }, select: { runId: true } });
  if (!t) {
    await prisma.runTranscript.create({
      data: {
        runId: run.id,
        messages: [
          { role: 'system', content: 'You are the Lumey agent.' },
          { role: 'user', content: 'Implement the offline transaction queue.' },
          { role: 'assistant', content: 'Done — opened PR #42 for review.' },
        ],
        turns: 3, revisions: 0, inputTokens: 10, outputTokens: 5, totalTokens: 15,
      },
    });
  }
  console.log(JSON.stringify({ runId: run.id }));
}
main().then(() => process.exit(0)).catch((e) => { console.error(e.message); process.exit(1); });

/**
 * Live proof of durable transcript persistence: write a realistic conversation
 * through the REAL saveTranscript service onto the most-recent run, then read it
 * back via getTranscript (the same call the API handler makes). Proves the
 * store → read path end-to-end against the live DB. (The loop → snapshot wiring
 * is covered by unit tests.)
 */
import prisma from '../src/config/database';
import { saveTranscript, getTranscript } from '../src/services/runTranscript.service';

(async () => {
  const run = await prisma.agentRun.findFirst({
    orderBy: { createdAt: 'desc' },
    select: { id: true, taskId: true },
  });
  if (!run) { console.log('no runs'); return; }

  await saveTranscript(run.id, {
    messages: [
      { role: 'user', content: 'Build a sales analytics dashboard with a revenue-by-month chart.' },
      { role: 'assistant', content: 'Let me look at the existing dashboard components first.', toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{"path":"src/pages/Dashboard.tsx"}' }] },
      { role: 'tool', content: 'export function Dashboard() { return <Grid>...</Grid> }', toolCallId: 'c1', name: 'read_file' },
      { role: 'assistant', content: 'I will add a RevenueChart component and wire it into the grid.', toolCalls: [{ id: 'c2', name: 'write_file', arguments: '{"path":"src/components/RevenueChart.tsx","content":"..."}' }] },
      { role: 'tool', content: 'wrote 42 lines to src/components/RevenueChart.tsx', toolCallId: 'c2', name: 'write_file' },
      { role: 'assistant', content: 'Done — the revenue-by-month chart is implemented and wired in. Please review.' },
    ],
    turns: 3,
    revisions: 0,
    usage: { inputTokens: 1840, outputTokens: 320, totalTokens: 2160 },
  });

  const stored = await getTranscript(run.id);
  console.log(JSON.stringify({
    taskId: run.taskId,
    runId: run.id,
    readBack: { messages: stored?.messages.length, turns: stored?.turns, totalTokens: stored?.totalTokens, lastRole: stored?.messages.at(-1)?.role },
  }, null, 2));
  await prisma.$disconnect();
})();

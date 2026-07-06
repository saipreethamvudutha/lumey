// Re-seed the SDLC demo run, then issue its receipt through the REAL service
// (assembles from run+steps+sdlc, hashes, persists) so the receipt panel renders.
import { issueRunReceipt } from '../src/services/runReceipt.service';
import { execSync } from 'child_process';

const out = execSync('npx tsx _demo/seed-sdlc.ts', { cwd: process.cwd() }).toString().trim();
const { runId } = JSON.parse(out.split('\n').pop()!);
(async () => {
  const receipt = await issueRunReceipt(runId);
  console.log(JSON.stringify({ runId, receiptDigest: (receipt as { digest?: string } | null)?.digest?.slice(0, 16), algo: (receipt as { algo?: string } | null)?.algo }));
  process.exit(0);
})();

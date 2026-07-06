import prisma from '../src/config/database';
import { resolveRoute } from '../src/modules/agent-runtime/runtime/model/routingPolicy';

async function main() {
  const org = await prisma.organization.findFirst({ where: { slug: 'exargen' } });
  const env = {
    LUMEY_LOCAL_MODEL: 'qwen2.5-coder:14b',
    LUMEY_FRONTIER_MODEL: 'gpt-4o-mini', LUMEY_FRONTIER_URL: 'https://gw.example/v1', LUMEY_FRONTIER_API_KEY: 'k',
  } as NodeJS.ProcessEnv;
  // A risky bug → should match the policy → FRONTIER (probe skipped? probing on: gw.example unreachable → falls to LOCAL with trail)
  const risky = await resolveRoute({ organizationId: org!.id, taskType: 'BUG', labels: ['risk:high'] }, env);
  console.log('risky bug   →', risky.kind, '|', risky.decision.reason, '| tried:', risky.decision.candidatesTried);
  // A plain chore → no match → default LOCAL
  const chore = await resolveRoute({ organizationId: org!.id, taskType: 'CHORE', labels: [] }, env);
  console.log('plain chore →', chore.kind, '|', chore.decision.reason);
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });

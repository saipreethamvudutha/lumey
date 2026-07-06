import prisma from '../src/config/database';
import { logModelRequest } from '../src/services/gatewayAudit.service';

async function main() {
  const org = await prisma.organization.findFirst({ where: { slug: 'exargen' } });
  const run = await prisma.agentRun.findFirst({ select: { id: true } });
  if (!org) throw new Error('no org');
  const base = { organizationId: org.id, runId: run?.id ?? null };
  logModelRequest({ ...base, providerKind: 'LOCAL', model: 'qwen2.5-coder:14b', outcome: 'ok',
    routeDecision: { source: 'default', reason: 'no policy matched → default tier LOCAL (sovereign-first order)' },
    latencyMs: 4200, inputTokens: 3200, outputTokens: 900, estimatedCostUsdMicros: 0 });
  logModelRequest({ ...base, providerKind: 'LOCAL', model: 'qwen2.5-coder:14b', outcome: 'ok',
    routeDecision: { source: 'default', reason: 'no policy matched → default tier LOCAL (sovereign-first order)' },
    latencyMs: 5100, inputTokens: 4100, outputTokens: 1200, estimatedCostUsdMicros: 0 });
  logModelRequest({ ...base, providerKind: 'FRONTIER', model: 'gpt-4o-mini', outcome: 'ok',
    routeDecision: { source: 'route-policy', reason: 'policy "frontier for risky bugs" (taskType=BUG labels=risk:high) → FRONTIER:gpt-4o-mini', policyName: 'frontier for risky bugs' },
    latencyMs: 950, inputTokens: 2800, outputTokens: 640, estimatedCostUsdMicros: 804 });
  logModelRequest({ ...base, providerKind: 'LOCAL', model: 'qwen2.5-coder:14b', outcome: 'error',
    routeDecision: { source: 'fallback', reason: 'agent prefers gpt-4o → FRONTIER; FRONTIER budget-exceeded → fell back to LOCAL', candidatesTried: ['FRONTIER:budget-exceeded'], fallback: { from: 'FRONTIER', to: 'LOCAL', reason: 'budget-exceeded' } },
    latencyMs: 12000, inputTokens: 1000, outputTokens: 0, estimatedCostUsdMicros: 0 });
  await new Promise((r) => setTimeout(r, 500)); // fire-and-forget writes settle
  console.log('rows now:', await prisma.modelRequestLog.count());
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });

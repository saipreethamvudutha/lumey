import type { Request, Response, NextFunction } from 'express';
import { listModelProviders } from './runtime/model/modelProviders';
import { probeProvider, resetHealthCache } from './runtime/model/modelHealth';
import { checkReadiness } from './runtime/model/modelReadiness';
import { envWithOrgProviders } from '../../services/modelProviderConfig.service';
import { NotFoundError, ValidationError } from '../../utils/errors';

// GET /api/v1/models/providers — the configured model tiers (local / self-hosted
// / frontier), their status, and which is the default, with the caller org's
// DB-saved connections overlaid on the deployment env. Redacted: descriptors
// only, never an API key or a credentialed URL.
export async function listModelProvidersHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const env = await envWithOrgProviders(req.user?.organizationId);
    res.json({ success: true, data: listModelProviders(env) });
  } catch (err) {
    next(err);
  }
}

// POST /api/v1/models/providers/:id/check — probe a tier's endpoint (reachable /
// auth-failed / unreachable + latency) and whether agents can use its model, through the org's effective config.
// Only the server-resolved provider is probed, addressed by tier id — never a
// caller-supplied URL (no SSRF).
export async function checkModelProviderHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const env = await envWithOrgProviders(req.user?.organizationId);
    const provider = listModelProviders(env).find((p) => p.id === req.params.id);
    if (!provider) throw new NotFoundError('Model provider');
    if (!provider.configured) throw new ValidationError('This model tier is not configured.');
    resetHealthCache(provider.kind); // the person asking has probably just changed something
    const health = await probeProvider(provider.kind, env);
    const readiness = health.status === 'healthy' && provider.model ? await checkReadiness(provider.kind, provider.model, env) : null;
    res.json({ success: true, data: { ...health, readiness } });
  } catch (err) {
    next(err);
  }
}

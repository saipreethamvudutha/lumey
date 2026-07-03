import type { Request, Response, NextFunction } from 'express';
import { listModelProviders } from './runtime/model/modelProviders';
import { probeProvider } from './runtime/model/modelHealth';
import { NotFoundError, ValidationError } from '../../utils/errors';

// GET /api/v1/models/providers — the configured model tiers (local / self-hosted
// / frontier), their status, and which is the default. Redacted: descriptors
// only, never an API key or a credentialed URL.
export async function listModelProvidersHandler(_req: Request, res: Response, next: NextFunction) {
  try {
    res.json({ success: true, data: listModelProviders() });
  } catch (err) {
    next(err);
  }
}

// POST /api/v1/models/providers/:id/check — probe a tier's endpoint (reachable /
// auth-failed / unreachable + latency). Only the server-configured provider is
// probed, addressed by tier id — never a caller-supplied URL (no SSRF).
export async function checkModelProviderHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const provider = listModelProviders().find((p) => p.id === req.params.id);
    if (!provider) throw new NotFoundError('Model provider');
    if (!provider.configured) throw new ValidationError('This model tier is not configured.');
    res.json({ success: true, data: await probeProvider(provider.kind) });
  } catch (err) {
    next(err);
  }
}

/**
 * SSO handlers (PR2) — the three public endpoints of the OIDC login flow.
 * All under /api/v1/auth/sso/*; none require authentication (they ARE the
 * authentication).
 *
 * Error posture: `discover` returns JSON like any API; `start` and `callback`
 * are BROWSER NAVIGATIONS, so failures redirect to the SPA login with a
 * generic `?sso=error` — details are logged server-side, never shown to the
 * (possibly attacker-controlled) browser.
 */
import type { Request, Response, NextFunction } from 'express';
import { discoverSsoProvider, startSso, handleSsoCallback, frontendReturnUrl } from '../services/sso.service';
import { getRefreshCookieOptions } from './auth.handler';
import { securityLogger } from '../lib/logger';

function loginRedirect(res: Response, params: Record<string, string>) {
  const url = new URL('/login', frontendReturnUrl());
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  res.redirect(302, url.toString());
}

// GET /api/v1/auth/sso/discover?email= — does any IdP claim this domain?
export async function discoverHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const email = String(req.query.email ?? '');
    res.json({ success: true, data: { provider: await discoverSsoProvider(email) } });
  } catch (err) {
    next(err);
  }
}

// GET /api/v1/auth/sso/:providerId/start — 302 to the IdP.
export async function startHandler(req: Request, res: Response) {
  try {
    res.redirect(302, await startSso(req.params.providerId));
  } catch (err) {
    securityLogger.warn({ event: 'sso_start_failed', providerId: req.params.providerId, err: (err as Error).message }, 'sso start failed');
    loginRedirect(res, { sso: 'error' });
  }
}

// GET /api/v1/auth/sso/callback?code&state — complete the flow, set the
// refresh cookie, bounce to the SPA (its boot refresh picks up the session).
export async function callbackHandler(req: Request, res: Response) {
  const { code, state, error } = req.query as Record<string, string | undefined>;
  try {
    if (error) {
      // The IdP itself refused (user cancelled, consent denied, …).
      securityLogger.warn({ event: 'sso_idp_error', error }, 'sso idp error');
      loginRedirect(res, { sso: 'error' });
      return;
    }
    if (!code || !state) {
      loginRedirect(res, { sso: 'error' });
      return;
    }
    const session = await handleSsoCallback(
      { code, state },
      { userAgent: req.headers['user-agent'], ip: req.ip },
    );
    res.cookie('refreshToken', session.refreshToken, getRefreshCookieOptions());
    loginRedirect(res, { sso: 'success' });
  } catch (err) {
    securityLogger.warn({ event: 'sso_callback_failed', err: (err as Error).message, ip: req.ip }, 'sso callback failed');
    loginRedirect(res, { sso: 'error' });
  }
}

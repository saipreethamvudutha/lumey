import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { randomUUID } from 'node:crypto';
import cookieParser from 'cookie-parser';
import path from 'path';
import os from 'node:os';

import { env } from './config/env';
import { logger } from './lib/logger';
import { corsOptions } from './config/cors';
import { errorHandler } from './middleware/errorHandler';
import { apiLimiter } from './middleware/rateLimiter';
import { requireOrigin } from './middleware/requireOrigin';
import { stripDangerousKeys } from './middleware/stripDangerousKeys';
import prisma from './config/database';
import { syncPermissionDefinitions } from './services/permissionSync.service';
import { ensureLumeysEverywhere } from './modules/team/roster';
import { missionEngine } from './modules/team/missionEngine';
import { teamModule } from './modules/team';
import { mcpModule } from './modules/mcp';
import { mcpServerRouter } from './modules/mcp/server';

import authRoutes from './routes/auth.routes';
import rbacRoutes from './routes/rbac.routes';
import projectRoutes from './routes/project.routes';
import taskRoutes from './routes/task.routes';
import milestoneRoutes from './routes/milestone.routes';
import decisionRoutes from './routes/decision.routes';
import projectAckRoutes from './routes/projectAcknowledgment.routes';
import deliverableRoutes from './routes/deliverable.routes';
import projectDocumentRoutes from './routes/projectDocument.routes';
import statusUpdateRoutes from './routes/statusUpdate.routes';
import auditRoutes from './routes/audit.routes';
import userRoutes from './routes/user.routes';
import activityRoutes from './routes/activity.routes';
import analyticsRoutes from './routes/analytics.routes';
import adminRoutes from './routes/admin.routes';
import dailyUpdateRoutes from './routes/dailyUpdate.routes';
import sprintRoutes from './routes/sprint.routes';
import customFieldRoutes from './routes/customField.routes';
import agentRoutes from './routes/agent.routes';
import setupRoutes from './routes/setup.routes';
import githubIntegrationRoutes from './routes/githubIntegration.routes';
import projectIngestionRoutes from './routes/projectIngestion.routes';
import projectForecastRoutes from './routes/projectForecast.routes';
import clientActionsRoutes from './routes/clientActions.routes';
import recentProgressRoutes from './routes/recentProgress.routes';
import currentSprintRoutes from './routes/currentSprint.routes';
import todayRoutes from './routes/today.routes';
import openapiRoutes from './routes/openapi.routes';
import organizationRoutes from './routes/organization.routes';
import agentSkillRoutes from './routes/agentSkill.routes';
import digestRoutes from './routes/digest.routes';
import intakeRoutes from './routes/intake.routes';
import scimRoutes from './routes/scim.routes';
import metricsRoutes from './routes/metrics.routes';
import observabilityRoutes from './routes/observability.routes';
import { initTracing } from './observability/tracing';

import { ModuleRegistry, DbEntitlements } from './kernel';
import { getDefaultOrganizationId } from './services/organization.service';
import { commentsModule } from './modules/comments';
import { notificationsModule } from './modules/notifications';
import { agentRuntimeModule } from './modules/agent-runtime';
import { recoverInterruptedRuns } from './modules/agent-runtime/runQueue.service';
import { runWorkerPool } from './modules/agent-runtime/runWorker';
import { messageSweep } from './modules/agent-runtime/agentMessages';
import { learningSweep } from './modules/agent-runtime/agentLearning';
import { slackButtons } from './modules/agent-runtime/slackButtons';
import { alertSweep } from './services/alert.service';
import alertRoutes from './routes/alert.routes';
import { agentScheduler } from './modules/agent-runtime/agentScheduler';
import { warmLocalModel } from './modules/agent-runtime/runtime/model/warmup';

const app = express();

// ── Kernel: capability modules ──────────────────────────────────────────
// Modules register here and are mounted by entitlement, in dependency order.
// M0 migrates `comments` as the first module; the rest follow incrementally.
// `mount` is synchronous (slots into the route section below); `boot` runs
// each module's init hook during bootstrap, before the listener opens.
// Entitlements resolve DB-row-first per organization with the env config as
// fallback (PR1). Constructed sync (mounting below needs it now, answering
// from env); hydrated from the default org's rows during bootstrap, before
// registry.boot() — see kernel/dbEntitlements.ts for the exact semantics.
const entitlements = new DbEntitlements();
const registry = new ModuleRegistry(entitlements);
registry.register(commentsModule);
registry.register(notificationsModule);
registry.register(agentRuntimeModule);
registry.register(teamModule);
registry.register(mcpModule);

// Middleware stack — Security hardened
//
// `connect-src` matters for the cross-origin Vercel ↔ Railway production
// setup (QA finding H-C2): when CSP is set without an explicit connect-src,
// browsers fall back to `default-src 'self'`, which BLOCKS the SPA's XHR
// from the Vercel domain to the Railway backend domain. Symptom in prod:
// every fetch fails silently with a CSP violation in the console. We add
// the backend's own public URL plus every entry in CORS_ORIGIN so the
// frontend hostname can talk back, and also include the Railway internal
// proxy host fallback for first-deploy debugging.
const corsOriginList = env.CORS_ORIGIN
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const cspConnectSrc = ["'self'", ...corsOriginList];
if (env.BACKEND_PUBLIC_URL) cspConnectSrc.push(env.BACKEND_PUBLIC_URL);

app.use(helmet({
  crossOriginResourcePolicy: false,
  hsts: { maxAge: 31536000, includeSubDomains: true, preload: true },
  contentSecurityPolicy: env.NODE_ENV === 'production' || env.LUMEY_WEB_DIR ? {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:"],
      // Connect-src includes self + the configured frontend origin(s) so
      // the SPA's fetch to /api/v1/* isn't blocked by a stricter default.
      connectSrc: cspConnectSrc,
      frameAncestors: ["'none'"],
      formAction: ["'self'"],
      // On this computer the pages come over plain http.
      ...(env.LUMEY_WEB_DIR ? { upgradeInsecureRequests: null } : {}),
    },
  } : false,
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  frameguard: { action: 'deny' },
}));
// Required so req.ip honors a single trusted reverse proxy (Heroku/Render/
// Cloudflare/Nginx in front). Without this, x-forwarded-for is consulted
// regardless of source — meaning an attacker on a direct internet socket can
// forge their own IP into legal acknowledgment rows (QA finding #48). One
// hop is enough for our typical PaaS deployment; tighten further if you put
// multiple proxies in front.
app.set('trust proxy', env.TRUSTED_PROXY_HOPS);

app.use(cors(corsOptions));
// Structured request logging (2026-06-01 hardening — replaces morgan's
// freeform text). Emits one JSON line per request with a stable
// `requestId` (honours an inbound `x-request-id` for cross-service
// correlation, else mints a UUID) so logs are queryable + traceable.
app.use(
  pinoHttp({
    logger,
    genReqId: (req, res) => {
      const incoming = req.headers['x-request-id'];
      const id = (Array.isArray(incoming) ? incoming[0] : incoming) || randomUUID();
      res.setHeader('x-request-id', id);
      return id;
    },
    // Quieter health/readiness probes — they fire constantly and carry
    // no signal. Everything else logs at info; 4xx/5xx escalate.
    autoLogging: {
      ignore: (req) => req.url === '/api/v1/health' || req.url === '/api/v1/ready',
    },
    customLogLevel: (_req, res, err) =>
      err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
  }),
);
// Tight cap on /auth so a 25MB email payload can't burn bcrypt CPU before
// validation kicks in (QA finding #6/#17). Mounted ahead of the catch-all
// 25MB parser so it wins for /auth/* paths.
app.use('/api/v1/auth', express.json({ limit: '8kb' }));
// GitHub webhook needs the RAW body Buffer for HMAC verification — the
// default JSON parser consumes the buffer before the handler sees it. We
// capture it onto req.rawBody only for the webhook path so memory cost is
// minimal. 1MB cap matches GitHub's max webhook payload size.
app.use('/api/v1/integrations/github/webhook', express.json({
  limit: '1mb',
  verify: (req, _res, buf) => { (req as unknown as { rawBody: Buffer }).rawBody = Buffer.from(buf); },
}));
app.use(express.json({ limit: '25mb' }));
// Defense-in-depth against prototype-pollution payloads. Sits AFTER all
// JSON parsers (so it runs on every parsed body) and BEFORE any handler /
// validator. Round 2 finding R3.
app.use(stripDangerousKeys);
app.use(cookieParser());
// CSRF smoke filter: state-changing requests without an Origin (or Referer)
// header are refused with 403. Sits after cookieParser so refresh-cookie
// flows still work when Origin IS sent (the common case). See requireOrigin
// for the carve-outs (public CMS, /uploads, GET/HEAD/OPTIONS).
// Outside AI clients (MCP). They are programs, not browsers: no Origin, no cookie, their own token.
app.use('/mcp', mcpServerRouter);
app.use(requireOrigin);
app.use(apiLimiter);
app.use(
  '/uploads',
  express.static(path.resolve(process.cwd(), 'uploads'), {
    setHeaders: (res) => {
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader(
        'Cache-Control',
        env.NODE_ENV === 'production'
          ? 'public, max-age=31536000, immutable'
          : 'public, max-age=0, must-revalidate'
      );
    },
  })
);

// Liveness — "the process is up". Cheap; never touches the DB so a
// transient DB blip doesn't get the pod killed by the orchestrator.
app.get('/api/v1/health', (_req, res) => {
  res.json({ success: true, data: { status: 'ok', timestamp: new Date().toISOString() } });
});

// Readiness — "the process can serve traffic" (2026-06-01 hardening).
// Pings the DB with a trivial `SELECT 1`; returns 503 when the DB is
// unreachable so the load balancer / k8s readiness gate stops routing
// to a pod whose Postgres connection is dead instead of serving errors.
app.get('/api/v1/ready', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ success: true, data: { status: 'ready' } });
  } catch (err) {
    logger.error({ err }, 'readiness probe failed: DB unreachable');
    res.status(503).json({ success: false, error: { code: 'NOT_READY', message: 'Database unreachable' } });
  }
});

// Routes
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/rbac', rbacRoutes);
app.use('/api/v1/projects', projectRoutes);
app.use('/api/v1', taskRoutes);
app.use('/api/v1', milestoneRoutes);
app.use('/api/v1', decisionRoutes);
app.use('/api/v1', projectAckRoutes);
app.use('/api/v1', deliverableRoutes);
app.use('/api/v1', projectDocumentRoutes);
// Kernel-managed capability modules (M0: comments). Mounted in dependency
// order, gated by entitlement.
registry.mount(app);
app.use('/api/v1', statusUpdateRoutes);
app.use('/api/v1/users', userRoutes);
app.use('/api/v1', activityRoutes);
app.use('/api/v1/analytics', analyticsRoutes);
app.use('/api/v1/admin', adminRoutes);
app.use('/api/v1/organization', organizationRoutes);
app.use('/api/v1/agent-skills', agentSkillRoutes);
app.use('/api/v1', alertRoutes);
app.use('/api/v1/digest', digestRoutes);
// Public machine intake — token-gated inside the router (no user session).
app.use('/api/v1/intake', intakeRoutes);
app.use('/api/v1/observability', observabilityRoutes);
// SCIM 2.0 provisioning (PR2). IdPs send Content-Type application/scim+json,
// which the global JSON parser ignores — parse both types here. Bearer-token
// gated inside the router; 404s wholesale when LUMEY_SCIM_TOKEN is unset.
app.use('/scim/v2', express.json({ limit: '256kb', type: ['application/json', 'application/scim+json'] }), scimRoutes);
// Prometheus scrape (PR3) — text exposition at the app root; optionally
// bearer-gated via LUMEY_METRICS_TOKEN.
app.use('/metrics', metricsRoutes);
app.use('/api/v1', dailyUpdateRoutes);
app.use('/api/v1', sprintRoutes);
app.use('/api/v1', customFieldRoutes);
app.use('/api/v1', agentRoutes);
app.use('/api/v1', setupRoutes);
// 2026-05-23 — OpenAPI spec serving. Mounted alongside the other API
// routes at /api/v1/openapi.json + /api/v1/docs. Documents the agent
// control plane endpoints (Layer 2) + extends to additional surfaces
// as they're registered. Public — exposing the spec doesn't grant
// access, just describes what's there.
app.use('/api/v1', openapiRoutes);
app.use('/api/v1', githubIntegrationRoutes);
app.use('/api/v1', projectIngestionRoutes);
app.use('/api/v1', projectForecastRoutes);
app.use('/api/v1', clientActionsRoutes);
app.use('/api/v1', recentProgressRoutes);
app.use('/api/v1', currentSprintRoutes);
// "Done today" daily-wrap-up endpoint — role-aware visibility computed
// inside the service.
app.use('/api/v1', todayRoutes);
app.use('/api/v1', auditRoutes);

app.use('/api', (_req, res) => {
  res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'No such address in the API' } });
});

// The web app itself, when this server is the whole product. Unknown pages get the app,
// which has its own "not found".
if (env.LUMEY_WEB_DIR) {
  const web = path.resolve(env.LUMEY_WEB_DIR);
  app.use('/assets', express.static(path.join(web, 'assets'), { immutable: true, maxAge: '1y' }), (_req, res) => { res.sendStatus(404); });
  app.use(express.static(web, { index: false, setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }));
  app.get(/^\/(?!api\/|mcp|uploads\/|scim\/|metrics)/, (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(web, 'index.html'));
  });
}

// Error handler (must be last)
app.use(errorHandler);

let server: ReturnType<typeof app.listen>;

let shuttingDown = false;
let recoveryTimer: NodeJS.Timeout | undefined;
const shutdown = async (signal?: string) => {
  // Guard against double-fire (SIGTERM then SIGINT, or a handler racing
  // an uncaught-exception exit).
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down gracefully');
  // Stop claiming new runs and hand the ones in progress back to the queue, saved,
  // so another server continues them. Bounded so a stuck run can't block the
  // deploy; one that misses the deadline is picked up when its lease expires.
  if (recoveryTimer) clearInterval(recoveryTimer);
  await agentScheduler.stop();
  messageSweep.stop();
  learningSweep.stop();
  alertSweep.stop();
  slackButtons.stop();
  await missionEngine.stop();
  await Promise.race([
    runWorkerPool.stop(),
    new Promise<void>((resolve) => { const t = setTimeout(resolve, 10_000); if (typeof (t as any).unref === 'function') (t as any).unref(); }),
  ]);
  // 2026-06-01 hardening — DRAIN in-flight requests before tearing down
  // the DB. Previously `server.close()` was fire-and-forget and
  // `prisma.$disconnect()` + `process.exit(0)` ran immediately, killing
  // any request mid-flight on every deploy/scale event. Now we await the
  // close (no new connections accepted, existing ones drain) with a hard
  // 10s ceiling so a hung keep-alive socket can't block the deploy.
  await new Promise<void>((resolve) => {
    const t = setTimeout(() => {
      logger.warn('shutdown drain timed out after 10s — forcing close');
      resolve();
    }, 10_000);
    if (typeof (t as any).unref === 'function') (t as any).unref();
    if (server) server.close(() => { clearTimeout(t); resolve(); });
    else { clearTimeout(t); resolve(); }
  });
  await prisma.$disconnect();
  process.exit(0);
};

async function bootstrap() {
  // Idempotently sync the permission catalog so newly-introduced permissions
  // (e.g. the deliverable.* set) land in production without manual seeding.
  // Only inserts rows that don't yet exist — admin RBAC tweaks are preserved.
  const permSync = await syncPermissionDefinitions();
  if (permSync.inserted > 0) {
    logger.info({ inserted: permSync.inserted, total: permSync.total }, 'permission sync');
  }

  // The built-in agent team, for every organization that does not have it yet.
  try {
    await ensureLumeysEverywhere();
  } catch (err) {
    logger.warn({ err }, 'could not set up the built-in agent team (non-fatal)');
  }

  // OTLP tracing (PR3): registers the exporter only when configured; spans
  // stay no-ops otherwise. Never fatal.
  await initTracing();

  // Hydrate DB-backed entitlements for the default org BEFORE module boot so
  // init hooks honor the org's rows. Non-fatal: on failure the env fallback
  // keeps answering (entitlements must never block startup).
  try {
    const orgId = await getDefaultOrganizationId();
    await entitlements.hydrate(prisma, orgId);
    logger.info({ organizationId: orgId }, 'entitlements hydrated from DB');
  } catch (err) {
    logger.warn({ err }, 'entitlement hydration failed — using env defaults (non-fatal)');
  }

  // Boot capability modules (init hooks / event subscriptions) before the
  // listener opens, so subscriptions are live before the first request.
  await registry.boot();
  logger.info({ modules: registry.enabledModuleIds() }, 'kernel modules enabled');

  // Durable run queue recovery: a QUEUED run a previous process didn't get to is
  // left for a worker to drain; a run cut off mid-execution continues from its
  // saved transcript. Non-fatal.
  try {
    await recoverInterruptedRuns();
  } catch (err) {
    logger.warn({ err }, 'interrupted-run recovery failed (non-fatal)');
  }

  // Start the worker pool that drains the durable run queue. Concurrency bounds
  // how many runs execute at once (backpressure); the lease is renewed at half
  // its interval while a run runs. Tunable via env, sane defaults otherwise.
  const workerConcurrency = Math.max(1, Number(process.env.LUMEY_RUN_WORKERS ?? 2) || 2);
  const leaseMs = Math.max(5_000, Number(process.env.LUMEY_RUN_LEASE_MS ?? 60_000) || 60_000);
  const pollIntervalMs = Math.max(100, Number(process.env.LUMEY_RUN_POLL_MS ?? 1_000) || 1_000);
  // Leases are matched on the worker id, so it must be unique across servers and
  // restarts: two servers both calling themselves "worker-1" could renew each
  // other's leases and run the same task twice.
  const workerIdPrefix = `${os.hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;
  missionEngine.start();
  runWorkerPool.start({ concurrency: workerConcurrency, leaseMs, pollIntervalMs, workerIdPrefix });
  // Keep looking for runs whose server died, so a survivor takes over within
  // about two leases instead of at the next restart.
  recoveryTimer = setInterval(() => {
    void recoverInterruptedRuns().catch((err) => logger.warn({ err }, 'interrupted-run recovery sweep failed (non-fatal)'));
  }, leaseMs);
  recoveryTimer.unref();
  messageSweep.start();
  learningSweep.start();
  alertSweep.start();
  slackButtons.start();

  // Autonomous pickup: start runs for ready cards assigned to agents that a person has
  // allowed to work by themselves. No agent is by default, so this does nothing until then.
  if (process.env.LUMEY_SCHEDULER_ENABLED !== 'false') {
    const schedulerIntervalMs = Math.max(1_000, Number(process.env.LUMEY_SCHEDULER_INTERVAL_MS ?? 15_000) || 15_000);
    const schedulerBatchSize = Math.max(1, Number(process.env.LUMEY_SCHEDULER_BATCH ?? 5) || 5);
    agentScheduler.start({ intervalMs: schedulerIntervalMs, batchSize: schedulerBatchSize });
  }

  // Warm the local model in the background so the first agent run isn't cold.
  // Fire-and-forget — never blocks the listener; no-op without a local model.
  void warmLocalModel().then((warmed) => {
    if (warmed) logger.info({ model: process.env.LUMEY_LOCAL_MODEL }, 'local model warmed');
  });

  const host = env.HOST ?? (env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');
  server = app.listen(env.PORT, host, () => {
    logger.info({ host, port: env.PORT, env: env.NODE_ENV }, 'server listening');
  });

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

// 2026-06-01 hardening — process-level safety net. Previously an
// unhandled rejection or uncaught exception (e.g. inside a background
// `void runSweep()`) crashed with Node's default warning and no
// structured cause. Now we log it on the security/error channel and, for
// a truly uncaught exception (unknown process state), exit so the
// orchestrator restarts a clean instance.
process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'unhandledRejection (process kept alive)');
});
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'uncaughtException — exiting for a clean restart');
  // Best-effort drain, then hard exit. Don't await indefinitely.
  void shutdown('uncaughtException').finally(() => process.exit(1));
});

bootstrap().catch(async (error) => {
  logger.fatal({ err: error }, 'failed to start server');
  await prisma.$disconnect();
  process.exit(1);
});

export default app;

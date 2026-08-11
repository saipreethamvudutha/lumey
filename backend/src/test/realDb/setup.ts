/**
 * Real-DB suite setup — runs before any test file (see vitest.real-db.config.ts
 * `setupFiles`). Its one job: point the `config/database` singleton at the SAME
 * throwaway Postgres the harness uses.
 *
 * Why this is needed: most real-DB tests talk to Postgres only through
 * `getTestPrisma()` (an explicit client on the resolved test URL). But a test
 * that exercises a *service* — e.g. `claimNextRun`, which imports the singleton
 * from `config/database` — would otherwise hit `DATABASE_URL` (the DEV DB) and
 * silently see none of the test's fixtures.
 *
 * This used to align the two ONLY when `DATABASE_URL_TEST` was set, which meant
 * the documented default path (`docker compose up` then `npm run test:real-db`,
 * no env override) split the suite across two databases: fixtures written by
 * the harness into the test DB, service rows written into the dev DB. Tests
 * failed with foreign-key violations that pointed nowhere near the cause, and
 * the dev database quietly accumulated rows from every run.
 *
 * It now takes whatever the harness itself resolved, so the two cannot diverge
 * however the URL was chosen.
 */
import { testDatabaseUrl } from './harness';

process.env.DATABASE_URL = testDatabaseUrl();

/**
 * Real-DB suite setup — runs before any test file (see vitest.real-db.config.ts
 * `setupFiles`). Its one job: point the `config/database` singleton at the SAME
 * throwaway Postgres the harness uses.
 *
 * Why this is needed: most real-DB tests talk to Postgres only through
 * `getTestPrisma()` (an explicit client on `DATABASE_URL_TEST`). But a test that
 * exercises a *service* — e.g. `claimNextRun`, which imports the singleton from
 * `config/database` — would otherwise hit `DATABASE_URL` (the dev DB), not the
 * test DB, and silently see none of the test's fixtures. Aligning the two here
 * (before `config/database` is ever imported) keeps singleton-backed services
 * hermetic, locally and in CI (where only `DATABASE_URL_TEST` is set).
 */
const testUrl = process.env.DATABASE_URL_TEST;
if (testUrl) {
  process.env.DATABASE_URL = testUrl;
}

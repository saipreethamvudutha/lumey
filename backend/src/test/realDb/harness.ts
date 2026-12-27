/**
 * Phase-3 harness — real Postgres on port 55432.
 *
 * The integration tests in this folder run against a THROWAWAY Postgres
 * instance, not the `prismaMock` deep mock. They exist to catch the class
 * of bugs that mocks cannot:
 *
 *   1. **SQL constraint behavior.** Cascade deletes, ON DELETE SET NULL,
 *      check constraints, unique-index case-sensitivity (the prod bug
 *      we just fixed!). The mock returns whatever you stub it with — it
 *      can't tell you that a foreign-key FK violation would have happened.
 *
 *   2. **Migration correctness.** The mock never runs SQL, so a
 *      migration that references the wrong table name (the PR #134
 *      "User" vs "users" bug) sails through the unit suite and only
 *      crashes when Postgres actually tries to apply it.
 *
 *   3. **Transaction isolation.** Concurrent writes that should serialize.
 *      The mock's $transaction is a single-threaded pass-through.
 *
 *   4. **Timestamp arithmetic.** `lockedUntil <= NOW()`, the 24-hour
 *      nudge cooldown, etc. Stubs make these trivial; real time + real
 *      Postgres clock can surface ordering bugs.
 *
 * How it works:
 *
 *   - `getTestPrisma()` returns a singleton PrismaClient pointed at
 *     `DATABASE_URL_TEST` (default `postgresql://postgres:postgres@localhost:55432/lumey_test`).
 *   - `prepareSchema()` runs `prisma migrate deploy` once per test-process
 *     so every test file sees the latest schema. Idempotent; no-op when
 *     migrations are already applied.
 *   - `resetDb()` truncates every user-data table between tests so they
 *     don't see each other's writes. Uses TRUNCATE ... RESTART IDENTITY
 *     CASCADE so sequence values don't bleed either. Tests OPT IN by
 *     calling `await resetDb()` in their own `beforeEach` — keeps the
 *     harness explicit.
 *
 * What this DOESN'T do (deliberately):
 *
 *   - Doesn't seed data. Each test sets up exactly what it needs. The
 *     seed script targets the dev / Playwright DB; the real-DB suite
 *     is supposed to be a hermetic island.
 *   - Doesn't start the Express app. Tests import services + Prisma
 *     directly. Routing + middleware is covered by the supertest-based
 *     integration suite that uses prismaMock.
 */

import { PrismaClient } from '@prisma/client';
import { execSync } from 'node:child_process';
import path from 'node:path';

const DEFAULT_URL =
  'postgresql://postgres:postgres@localhost:55432/lumey_test';

let _client: PrismaClient | null = null;
let _schemaReady = false;

/**
 * Resolve the test DB URL. Order:
 *   1. `DATABASE_URL_TEST` — explicit override (CI sets this).
 *   2. `DATABASE_URL` — fallback only if it points at port 55432.
 *   3. The hardcoded default.
 *
 * The port is a HINT, not a guarantee. It used to be described as "a guard
 * against accidentally truncating the dev DB", and it is not one: a port says
 * nothing about which server answers on it. On one developer machine 5433 was
 * an unrelated project's Postgres, so the guard designed to protect the dev
 * database was pointing at a different product's data entirely.
 *
 * {@link assertTestDatabase} is the actual guard. It runs before anything
 * writes or truncates, and it proves identity rather than inferring it.
 */
export function testDatabaseUrl(): string {
  return resolveUrl();
}

function resolveUrl(): string {
  const fromExplicit = process.env.DATABASE_URL_TEST;
  if (fromExplicit) return fromExplicit;

  const fromMain = process.env.DATABASE_URL;
  if (fromMain && /:55432\//.test(fromMain)) return fromMain;

  return DEFAULT_URL;
}

/**
 * Marker proving a database was claimed by this harness.
 *
 * It lives in its OWN SCHEMA, not in `public`, and that is load-bearing rather
 * than tidy. `prisma migrate deploy` refuses with P3005 ("the database schema
 * is not empty") when it finds an unmanaged table in the schema it manages — so
 * a marker in `public` written before migrations breaks every fresh database,
 * including CI's, which gets a new container each run.
 *
 * A separate schema also means `resetDb` cannot reach it: the TRUNCATE only
 * enumerates `public`, so the claim survives without needing to be special-cased.
 */
const MARKER_SCHEMA = 'lumey_harness';
const MARKER_TABLE = 'claim';
/** Never truncated: re-running migrations to recreate this would be absurd. */
const PROTECTED_TABLES = ['_prisma_migrations'];

let _identityVerified = false;

/** What the harness observed about the database it is connected to. */
export interface DatabaseFacts {
  /** Database name from the URL. */
  readonly urlName: string;
  /** What the server says it actually served (`current_database()`). */
  readonly actualName: string;
  readonly hasMarker: boolean;
  readonly userTableCount: number;
  readonly adoptRequested: boolean;
}

export type SafetyDecision =
  | { readonly action: 'proceed' }
  | { readonly action: 'claim' }
  | { readonly action: 'refuse'; readonly reason: string };

/**
 * The rule, separated from the IO so it can be tested exhaustively without a
 * database in six different states. Every branch below is a case where running
 * the suite would TRUNCATE something.
 */
export function decideDatabaseSafety(f: DatabaseFacts): SafetyDecision {
  if (!/test/i.test(f.urlName)) {
    return {
      action: 'refuse',
      reason:
        `refusing to run the real-DB suite against "${f.urlName || '(unparseable URL)'}": ` +
        'the database name does not look like a test database. This suite TRUNCATES every table. ' +
        'Point DATABASE_URL_TEST at a throwaway database whose name contains "test".',
    };
  }
  // A URL can say anything; the CONNECTION is what gets truncated.
  if (f.actualName !== f.urlName) {
    return {
      action: 'refuse',
      reason: `connected to "${f.actualName}" but the URL names "${f.urlName}" — refusing to continue`,
    };
  }
  if (f.hasMarker) return { action: 'proceed' };
  if (f.userTableCount > 0 && !f.adoptRequested) {
    return {
      action: 'refuse',
      reason:
        `refusing to run the real-DB suite against "${f.actualName}": it holds ${f.userTableCount} table(s) ` +
        'and carries no Lumey test marker, so this harness has never claimed it. ' +
        'If it really is a throwaway, re-run with LUMEY_TEST_DB_ADOPT=1.',
    };
  }
  return { action: 'claim' };
}

/**
 * Prove this database is a throwaway test database before touching it.
 *
 * `prepareSchema()` applies migrations and `resetDb()` TRUNCATEs every user
 * table. Both are unrecoverable against the wrong target, so neither may run on
 * a database we have not positively identified.
 *
 * Three gates, cheapest first:
 *
 *   1. **The name must look like a test database.** A production or dev name
 *      is refused outright, before a single query.
 *   2. **Our marker claims it.** A database carrying the marker table was
 *      claimed by this harness previously — proven ours, proceed.
 *   3. **Otherwise it must be EMPTY.** A fresh database has no user tables and
 *      is safe to claim. A populated one without our marker is somebody else's
 *      data, and that is exactly the case that must fail.
 *
 * `LUMEY_TEST_DB_ADOPT=1` claims a populated database deliberately — the escape
 * hatch for an existing test DB created before this guard. It is loud and
 * opt-in on purpose: the failure mode being prevented is someone running the
 * suite against real data by accident, and an accident does not set an
 * environment variable.
 */
export async function assertTestDatabase(): Promise<void> {
  if (_identityVerified) return;
  const prisma = getTestPrisma();
  const url = resolveUrl();

  const urlName = (() => {
    try {
      return new URL(url).pathname.replace(/^\//, '');
    } catch {
      return '';
    }
  })();

  // The name gate runs before any query: a refusal should not need a
  // connection to a database we have already decided not to touch.
  const preflight = decideDatabaseSafety({
    urlName,
    actualName: urlName,
    hasMarker: false,
    userTableCount: 0,
    adoptRequested: false,
  });
  if (preflight.action === 'refuse' && !/connected to/.test(preflight.reason)) throw new Error(preflight.reason);

  const [{ current_database: actualName }] = await prisma.$queryRawUnsafe<{ current_database: string }[]>(
    'SELECT current_database()',
  );
  const marker = await prisma.$queryRawUnsafe<{ count: bigint }[]>(
    `SELECT count(*)::bigint AS count FROM pg_tables WHERE schemaname = '${MARKER_SCHEMA}' AND tablename = '${MARKER_TABLE}'`,
  );
  const userTables = await prisma.$queryRawUnsafe<{ tablename: string }[]>(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename NOT IN (${PROTECTED_TABLES.map((t) => `'${t}'`).join(', ')})`,
  );

  const decision = decideDatabaseSafety({
    urlName,
    actualName,
    hasMarker: Number(marker[0]?.count ?? 0) > 0,
    userTableCount: userTables.length,
    adoptRequested: process.env.LUMEY_TEST_DB_ADOPT === '1',
  });

  if (decision.action === 'refuse') throw new Error(decision.reason);
  if (decision.action === 'claim') {
    await prisma.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "${MARKER_SCHEMA}"`);
    await prisma.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS "${MARKER_SCHEMA}"."${MARKER_TABLE}" (claimed_at timestamptz NOT NULL DEFAULT now(), note text)`,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "${MARKER_SCHEMA}"."${MARKER_TABLE}" (note) SELECT 'claimed by the Lumey real-DB harness' ` +
        `WHERE NOT EXISTS (SELECT 1 FROM "${MARKER_SCHEMA}"."${MARKER_TABLE}")`,
    );
  }
  _identityVerified = true;
}

export function getTestPrisma(): PrismaClient {
  if (_client) return _client;
  const datasourceUrl = resolveUrl();
  _client = new PrismaClient({ datasourceUrl });
  return _client;
}

/**
 * Run `prisma migrate deploy` against the test DB. Cached after the first
 * call in this process — re-running is fast (Prisma checks `_prisma_migrations`)
 * but still adds ~200ms we don't need on every test file.
 */
export async function prepareSchema(): Promise<void> {
  if (_schemaReady) return;
  // Identity BEFORE migration: applying migrations is itself a write, and a
  // stray `_prisma_migrations` table in someone else's database is a mess even
  // when nothing is truncated afterwards.
  await assertTestDatabase();
  const url = resolveUrl();
  const backendDir = path.resolve(__dirname, '../../..');
  // Inherit stdout so a migration failure shows up in the test log
  // verbatim — much easier to diagnose than a swallowed error.
  execSync('npx prisma migrate deploy', {
    cwd: backendDir,
    env: { ...process.env, DATABASE_URL: url },
    stdio: 'inherit',
  });
  _schemaReady = true;
}

/**
 * Truncate every user-data table. Tables are discovered from the
 * `pg_tables` catalog so we don't have to maintain a hardcoded list
 * (Prisma migrations add new tables frequently). Excludes
 * `_prisma_migrations` (re-running it would cost a migrate deploy).
 *
 * RESTART IDENTITY makes generated UUID / serial sequences start fresh.
 * CASCADE handles FK chains so we don't have to truncate in dependency
 * order.
 */
export async function resetDb(): Promise<void> {
  // Not optional, and not cached away: a test file that calls resetDb without
  // prepareSchema must still be stopped. The verification itself is memoised,
  // so the cost after the first call is a boolean check.
  await assertTestDatabase();
  const prisma = getTestPrisma();
  const rows: { tablename: string }[] = await prisma.$queryRawUnsafe(`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public'
      AND tablename NOT IN (${PROTECTED_TABLES.map((t) => `'${t}'`).join(', ')})
  `);
  if (rows.length === 0) return;
  const list = rows.map((r) => `"${r.tablename}"`).join(', ');
  // A service may still be writing in the background (activity log, notifications) when its test
  // ends. Postgres then breaks the deadlock by refusing one side, so try again.
  for (let attempt = 1; ; attempt++) {
    try {
      await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
      return;
    } catch (err) {
      if (attempt === 5 || !String(err).includes('40P01')) throw err;
    }
  }
}

/**
 * Tenancy (PR1): every user/project now requires an organization. Tests get
 * one deterministic org per DB state — idempotent by slug, safe to call in
 * every fixture (resetDb truncates it, the next call recreates it).
 */
export async function ensureTestOrg(): Promise<string> {
  const prisma = getTestPrisma();
  const org = await prisma.organization.upsert({
    where: { slug: 'test-org' },
    update: {},
    create: { name: 'Test Org', slug: 'test-org' },
    select: { id: true },
  });
  return org.id;
}

/**
 * Disconnect the singleton client at the end of a test process.
 * Call from a top-level `afterAll` if you care about clean shutdown
 * (Vitest tolerates an orphaned connection but it produces noisy
 * "unfinished work" warnings).
 */
export async function disconnectTestPrisma(): Promise<void> {
  if (_client) {
    await _client.$disconnect();
    _client = null;
  }
  // Drop the memo with the connection: a new client may resolve a different
  // URL, and a verification that outlived its connection proves nothing.
  _identityVerified = false;
}

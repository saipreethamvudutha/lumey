/**
 * The real-DB harness's safety guard.
 *
 * A plain unit test (no `.real.` in the name) because the rule is pure — the
 * point of separating it from the IO is that "would this TRUNCATE the wrong
 * database?" can be answered without putting a database into six states.
 *
 * Why the guard exists: the previous one accepted any `DATABASE_URL` pointing
 * at **port 5433**, described as protection against truncating the dev DB. A
 * port identifies nothing. On one developer machine 5433 was an unrelated
 * project's Postgres, so the guard meant to protect one product's data was
 * aimed at another's.
 */
import { describe, it, expect } from 'vitest';
import { decideDatabaseSafety, type DatabaseFacts } from './harness';

const facts = (over: Partial<DatabaseFacts> = {}): DatabaseFacts => ({
  urlName: 'exargen_cc_test',
  actualName: 'exargen_cc_test',
  hasMarker: true,
  userTableCount: 40,
  adoptRequested: false,
  ...over,
});

describe('the name must look like a test database', () => {
  it('refuses a production-looking name before any query', () => {
    const d = decideDatabaseSafety(facts({ urlName: 'lumey_prod', actualName: 'lumey_prod' }));
    expect(d.action).toBe('refuse');
    expect(d.action === 'refuse' && d.reason).toMatch(/does not look like a test database/);
  });

  it('refuses a neighbouring project that happens to answer on the port', () => {
    // The actual scenario: :5433 served `furix_registry`, not our test DB.
    const d = decideDatabaseSafety(facts({ urlName: 'furix_registry', actualName: 'furix_registry' }));
    expect(d.action).toBe('refuse');
  });

  it('refuses an unparseable URL rather than guessing', () => {
    expect(decideDatabaseSafety(facts({ urlName: '', actualName: '' })).action).toBe('refuse');
  });

  it('accepts names that clearly mark a throwaway', () => {
    for (const name of ['exargen_cc_test', 'lumey_test', 'ci_test_db', 'TEST_DB']) {
      expect(decideDatabaseSafety(facts({ urlName: name, actualName: name })).action).not.toBe('refuse');
    }
  });
});

describe('the connection must serve the database the URL names', () => {
  it('refuses when the server served something else', () => {
    // A URL can say anything; the connection is what gets truncated.
    const d = decideDatabaseSafety(facts({ urlName: 'exargen_cc_test', actualName: 'production_test_mirror' }));
    expect(d.action).toBe('refuse');
    expect(d.action === 'refuse' && d.reason).toMatch(/connected to "production_test_mirror"/);
  });
});

describe('identity is proven by the marker, not assumed', () => {
  it('proceeds on a database this harness has claimed before', () => {
    expect(decideDatabaseSafety(facts({ hasMarker: true, userTableCount: 55 }))).toEqual({ action: 'proceed' });
  });

  it('claims a fresh, empty database', () => {
    expect(decideDatabaseSafety(facts({ hasMarker: false, userTableCount: 0 }))).toEqual({ action: 'claim' });
  });

  // The case that matters: populated, and never claimed by us. That is
  // somebody else's data no matter how test-ish the name looks.
  it('refuses a populated database it has never claimed', () => {
    const d = decideDatabaseSafety(facts({ hasMarker: false, userTableCount: 55 }));
    expect(d.action).toBe('refuse');
    expect(d.action === 'refuse' && d.reason).toMatch(/carries no Lumey test marker/);
  });

  it('adopts a populated database only when explicitly asked', () => {
    expect(decideDatabaseSafety(facts({ hasMarker: false, userTableCount: 55, adoptRequested: true }))).toEqual({
      action: 'claim',
    });
  });

  // Ordering matters: a bad NAME must not be rescued by the adopt flag, or the
  // escape hatch becomes a way to truncate production.
  it('does not let the adopt flag override the name check', () => {
    const d = decideDatabaseSafety(facts({ urlName: 'lumey_prod', actualName: 'lumey_prod', adoptRequested: true }));
    expect(d.action).toBe('refuse');
  });

  it('does not let the adopt flag override a mismatched connection', () => {
    const d = decideDatabaseSafety(facts({ actualName: 'other_test', adoptRequested: true }));
    expect(d.action).toBe('refuse');
  });
});

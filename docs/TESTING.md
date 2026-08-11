# Testing Guide

> This guide describes how to run and add tests today.
> The long-term plan lives at `.gstack/qa-reports/BASELINE_HARDENING_PLAN.md`.
> Right now we're at **Phase 0** of that plan: foundation in place, real coverage starts in Phase 2.

## Quick commands

| What I want to do | Command |
|---|---|
| Run all unit + component tests (both packages) | `npm test` |
| Same with coverage report | `npm run test:unit:coverage` |
| Watch tests in the backend during dev | `npm run test:watch --workspace=backend` |
| Watch tests in the frontend during dev | `npm run test:watch --workspace=frontend` |
| Run the Playwright smoke spec (needs dev server on :5174) | `npm run test:e2e` |
| Run typecheck + lint + unit + e2e (full local gate) | `npm run test:all` |
| Just typecheck | `npm run typecheck` |
| Lint (errors fail; warnings shown but allowed) | `npm run lint` |
| Lint strict (Phase 1.5 — fail on any warning) | `npm run lint:strict` |
| Auto-fix the lint issues that can be auto-fixed | `npm run lint:fix` |
| Format the whole tree with Prettier | `npm run format` |
| Check formatting without writing | `npm run format:check` |
| Audit production deps for known vulns | `npm run audit:strict` |
| Scan for unused TypeScript exports | `npm run dead-code` |

The unit suite is fast (~3 seconds total today; will grow). The e2e suite needs a running dev server + seeded local Postgres and takes ~25 seconds.

## Test layers

### Layer 1 — Unit tests (Vitest)

**Backend:** `backend/src/**/*.test.ts`. Run with `npm test --workspace=backend`.

Cover pure functions in `services/`, `utils/`, `validators/`, `middleware/`. Use mocked or no DB.

```ts
// backend/src/utils/password.test.ts — pattern to copy
import { describe, it, expect } from 'vitest';
import { hashPassword, comparePassword } from './password';

describe('password utils', () => {
  it('hashes a password to a bcrypt string', async () => {
    const hash = await hashPassword('Admin@1234');
    expect(hash).toMatch(/^\$2[aby]\$\d{2}\$/);
  });
});
```

**Frontend:** `frontend/src/**/*.{test,spec}.{ts,tsx}`. Run with `npm test --workspace=frontend`.

Cover hooks, lib utils, presentational + interactive components. Uses jsdom + React Testing Library.

```tsx
// frontend/src/components/auth/Can.test.tsx — pattern to copy
import { render, screen } from '@testing-library/react';
import { Can } from './Can';
import { useAuthStore } from '@/stores/authStore';

beforeEach(() => {
  useAuthStore.setState({ permissions: [] });
});

it('renders fallback when permission is missing', () => {
  useAuthStore.setState({ permissions: ['task.view'] });
  render(<Can permission="task.edit_any" fallback={<span>locked</span>}>...</Can>);
  expect(screen.getByText('locked')).toBeInTheDocument();
});
```

### Layer 1b — Differential tests (`*.differential.test.ts`)

For code that normalises **more than one external contract into one internal
shape**. An ordinary unit test asks "does this input give the right output?"; a
differential test asks "do two providers that claim the same format end up
indistinguishable to everything above this layer?"

Reach for this whenever a seam absorbs vendor differences. Today that is the
model client; the same shape would fit a second git forge or a second object
store.

```ts
// providerDialects.differential.test.ts — pattern to copy
const DIALECTS = [OPENAI, GEMINI];               // one turn, two wire shapes

describe.each(DIALECTS.map((d) => [d.name, d] as const))('dialect: %s', (_n, d) => {
  it('normalises to the canonical ModelResponse', async () => {
    expect(normalise(await clientFor(fakeJson(d.nonStreaming)).client.complete(REQ)))
      .toEqual(EXPECTED);
  });
});
```

Three rules that make it worth writing:

1. **Differences live in fixtures, never in assertions.** If a test needs an
   `if (provider === 'gemini')`, the abstraction leaked — that difference was
   supposed to be the client's job to erase.
2. **Adding a provider adds a data entry, not a test body.** `describe.each`
   then runs every existing property against it for free.
3. **Assert mode-invariance too.** Streaming and non-streaming must agree with
   each other. A single-turn non-streaming `curl` once passed while the streamed
   agent loop was completely broken — that gap is where the bug lived.

**Prove the test can fail.** A regression test that never goes red is
decoration. Reintroduce the defect, watch the suite fail, restore, watch it
pass — and record which tests fired in the commit message. See
`git show` for the differential suite's commit for a worked example.

### Layer 1c — Property tests (`*.property.test.ts`, `fast-check`)

For claims that are **universal** — "no input ever…", "for any transcript…".
An example-based test proves the cases you thought of; a property test attacks
the ones you didn't, then shrinks any failure to a minimal reproducer.

Reach for it when a doc comment contains *never*, *always*, or *any*. Those
words are properties, and if they are true they are cheap to prove.

```ts
// worktreeSandbox.property.test.ts — pattern to copy
it('never returns a path outside root, for any input', () => {
  fc.assert(
    fc.property(hostile, (input) => {
      let out: string;
      try { out = sandbox.resolve(input); } catch { return; }  // throwing is allowed
      expect(isContained(out)).toBe(true);                     // returning outside is not
    }),
    { numRuns: 5000 },
  );
});
```

Three things that make the difference between a real property test and
decoration:

1. **State the permitted outcomes, not the expected value.** "Under root or it
   throws — no third outcome" is testable against any input. "Returns `/x/y`
   for `../y`" is just an example with extra ceremony.
2. **Pin every counterexample as a deterministic test.** A property run is
   stochastic; the case it found must not depend on a seed to stay fixed. See
   the `regression — the stranded lone tool message` block.
3. **Prove the generator reaches the interesting region.** This is the failure
   mode unique to property tests, and this repo has already hit it: the budget
   suite's model said "done" on turn one, so the ceiling never bound and five
   properties passed while exercising nothing. Property tests fail loudly when
   the code is wrong and *silently* when the generator is wrong — so assert the
   region is reached (`the harness genuinely drives multi-turn runs`).

Cost note: 5000 runs of pure path arithmetic is milliseconds; 60 runs of a full
`LoopController` with a real sandbox is not. Scale `numRuns` to what each
property actually exercises.

### Layer 1d — Fault-injection tests (`*.chaos.test.ts`, `crashConsistency`, adversarial)

For failures that arrive as **plausible output** rather than as errors: a
truncated stream, a process killed mid-write, a model that misbehaves on
purpose. Ordinary tests are poor at these because the system does not throw —
it returns something that looks fine.

The rule that governs all of them, learned the hard way in this repo:

> A fault-injection test fails loudly when the code is wrong, and **silently
> when the injection is wrong.**

Four real examples from this codebase, each of which passed while proving
nothing:

| Bug in the harness | Symptom |
|---|---|
| Generator returned cleanly once its script ended | The mid-stream failure never threw; the "surfaces an error" test passed because there was no error |
| Model said "done" on turn one | Every budget property ran a single turn; the ceiling never bound |
| Checkpoint chosen by array index | `persist` fires several times per turn, so the "resume from before the effect" test resumed from after it |
| Snapshot captured by reference | The live transcript kept growing, so every checkpoint equalled the final state |

So: **assert the hazard occurred.** Not the absence of a symptom — the presence
of the fault.

```ts
// Self-verifying: if this checkpoint knows about the PR, the test is not
// exercising the window it claims to.
expect(mentions(beforePr!, PR_MARKER)).toBe(false);

// The harness must genuinely drive multi-turn runs, or the ceiling never binds.
expect(model.charged.length).toBeGreaterThan(1);
```

And when a fix lands, **reintroduce the defect and watch the test fail.** Every
fix in the hardening programme records which tests fired when it was reverted;
a regression test that has never been red is an assumption, not evidence.

### Layer 1e — Metamorphic tests (`metamorphic.test.ts`)

For properties nobody writes an expected value for. Instead of "is this output
correct?" — which needs a known-correct answer — apply a transformation that
**should not matter** and check the outcome did not change:

- reordering things that are independent
- reformatting something whose format carries no meaning
- registering the same components in a different order

```ts
const forward = await applyInOrder([a, b]);
await reset();
const backward = await applyInOrder([b, a]);
expect(backward).toEqual(forward);
```

**Always pair a relation with a negative control.** A transformation that does
not actually transform anything passes forever while testing nothing — and two
empty sets compare equal, so a broken extractor looks like a proof. Each
relation here has a partner asserting the difference IS detected: dependent
calls that do not commute, changed staged content, a removed criterion, a
removed tool.

The highest-value shape is **cross-path**: two independent implementations of
the same thing, fed the same input, asserted to agree. `renderAcceptanceCriteria`
and `renderCriteria` render the criteria the agent is *told* and the criteria it
is *graded on*. If those drift the run is judged unfairly and nothing fails
loudly — which is precisely why it deserves a test rather than a reading.

### Running the real-DB suite safely

The suite `TRUNCATE`s every table, so the harness refuses to touch a database it
cannot positively identify. On first use against a fresh database it claims it
with a marker table; thereafter it recognises it automatically.

```bash
docker compose -f docker-compose.test.yml up -d
npm run test:real-db --workspace=backend
```

If you see **"carries no Lumey test marker"**, the harness has never claimed
that database and it is not empty. Confirm it really is a throwaway, then adopt
it once:

```bash
LUMEY_TEST_DB_ADOPT=1 npm run test:real-db --workspace=backend
```

Do not reach for that flag to make an error go away. The guard exists because
`DATABASE_URL` pointing at **port 5433** used to be treated as proof of a test
database, and a port proves nothing — on one machine 5433 served an unrelated
project's Postgres.

The test DB now listens on **55432**, chosen to sit outside the contended 543x
range rather than taking the obvious next number after the dev DB. That is
collision avoidance, not a safety mechanism: `assertTestDatabase()` is what
makes it safe, and it would refuse the wrong database on any port.

Both commands above work with no environment override — `setupFiles` points the
app's Prisma singleton at whatever the harness resolved. If you set
`DATABASE_URL_TEST` yourself, everything follows that instead.

### Layer 2 — Integration tests (Phase 3, deferred)

**Status: not yet implemented.** `supertest` is installed, but the Express app in `backend/src/index.ts` calls `bootstrap()` at module load time — connecting to Prisma, syncing permissions, and calling `app.listen()`. Importing it into a test would trigger all of that.

**Phase 3 will:**
1. Refactor `backend/src/index.ts` into two halves: a pure `createApp()` factory that returns the Express app, and a `bootstrap()` entry that's only called by the real server.
2. Add `backend/src/test/setup.ts` that boots a throwaway Postgres on port 55432, runs migrations, seeds, and resets between test files.
3. Write contract tests for all 224 endpoints + the role × endpoint permission matrix.

Until then, treat integration coverage as the responsibility of the Playwright E2E layer.

### Layer 3 — End-to-end (Playwright)

`frontend/tests/e2e/*.spec.ts`. Run with `npm run test:e2e` or just `npm test --workspace=frontend && npm run test:e2e`.

The smoke spec covers login + per-role landing + a few critical interactions. Today 16 specs; Phase 5 expands to ~60.

**Prereqs:**
- Dev server running on `http://localhost:5174` (`npm run dev:frontend`).
- Backend running on `http://localhost:3002` (`npm run dev:backend`).
- Local Postgres on `:5434` with seed loaded (`npm run db:seed --workspace=backend`).
- Playwright browsers installed (`npx playwright install chromium`).

## Coverage

Coverage reports are generated by Vitest's v8 provider. Each run writes `coverage/lcov.info` + `coverage/index.html` per package. The CI workflow uploads both as artifacts.

**Current thresholds: 0% (intentional).** Phase 2 raises backend service coverage to 85% (95% for auth/RBAC). Phase 4 raises frontend coverage to 70%. Once a target is set in `vitest.config.ts`, CI fails any PR that drops below it.

## CI

Two workflows run on every PR:

| Workflow | What it runs | Today |
|---|---|---|
| `.github/workflows/ci.yml` | typecheck + unit (with coverage) + build | new in Phase 0 |
| `.github/workflows/e2e.yml` | Playwright smoke spec against fresh Postgres | already existed |

Each job is independent; failures in one don't cancel the others.

## Adding a new test

1. **Backend service:** create `backend/src/services/{name}.service.test.ts` alongside the service file. Use the `password.test.ts` pattern. Aim for the coverage tier defined in the plan (95% for auth/RBAC, 90% for data integrity, 85% for feature surface, 70% for integrations).
2. **Frontend component:** create `{Name}.test.tsx` alongside the component. Use the `Can.test.tsx` pattern. RTL queries (`getByRole`, `getByText`, `getByLabelText`) preferred over CSS selectors.
3. **Frontend hook:** create `{name}.test.ts` alongside the hook. Use `renderHook` from RTL. See `usePermission.test.ts`.
4. **E2E:** add to `frontend/tests/e2e/{role}-{flow}.spec.ts`. Login helper at `tests/e2e/helpers/auth.ts`.

## Conventions

- **Test files live next to the file they test.** Not a separate `__tests__/` dir. Easier to find, easier to delete with the file.
- **Names**: `{filename}.test.ts` or `.spec.ts` — both work.
- **No real network calls in unit/component tests.** Mock axios at the module level, or pass props.
- **Real DB calls only in Phase-3 integration tests.** Throwaway Postgres on `:55432`, isolated from the dev DB on `:5432`.
- **Don't disable lint rules in test files** without a comment explaining why. Test files are code.
- **One assertion per behavior.** A test that asserts five things explodes its blame radius when one fails.

## Where the plan lives

`.gstack/qa-reports/BASELINE_HARDENING_PLAN.md` — the full 10-phase plan, file-by-file coverage mapping, and effort estimates. Read it before starting a new test phase.

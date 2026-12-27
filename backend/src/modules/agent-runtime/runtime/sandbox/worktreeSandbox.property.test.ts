/**
 * Phase 2.1 — property-based tests for path containment.
 *
 * The claim under test is absolute and has exactly two outcomes:
 *
 *   > For ANY input, `resolve` returns a path under `root`, or it throws.
 *   > There is no third outcome.
 *
 * A third outcome — returning a path outside root — is a sandbox escape, so
 * this is the one invariant in the runtime where "we tested the cases we
 * thought of" is not good enough. fast-check attacks it with traversal,
 * absolute paths, unicode, null bytes, and separator soup, then shrinks any
 * escape to a minimal reproducer.
 *
 * Two layers are covered, because the lexical check alone cannot see a symlink:
 *   - `resolve` — pure path arithmetic, no I/O.
 *   - `readFile`/`writeFile` — go through `resolveReal`, which follows symlinks
 *     and re-asserts containment against the physical target.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fc from 'fast-check';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { WorktreeSandbox } from './worktreeSandbox';

const ROOT = path.join(os.tmpdir(), 'lumey-prop-root');
const sandbox = WorktreeSandbox.forDir(ROOT, { owned: false });

/** Is `p` genuinely inside ROOT, by the same arithmetic an attacker must beat? */
function isContained(p: string): boolean {
  const rel = path.relative(ROOT, p);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Path-shaped noise, weighted toward the segments that break containment. */
const segment = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom('..', '.', '', 'a', 'dir', 'sub') },
  { weight: 2, arbitrary: fc.stringMatching(/^[a-zA-Z0-9._-]{0,12}$/) },
  { weight: 1, arbitrary: fc.constantFrom('...', '....', '..\\', '..', '․․') },
);

const pathish = fc
  .array(segment, { maxLength: 12 })
  .chain((segs) => fc.constantFrom('/', '\\', path.sep).map((sep) => segs.join(sep)));

/** Deliberately hostile inputs, including absolutes and control characters. */
const hostile = fc.oneof(
  pathish,
  fc.constantFrom(
    '/etc/passwd',
    '/',
    '//etc/passwd',
    '../../../../../../etc/passwd',
    '..',
    '../',
    './../',
    'a/../../b',
    '\0',
    'a\0b',
    'a/\0/b',
    '~',
    '~/secrets',
    '‮/etc/passwd',
    'café',
    'café',
    ' ',
    '\t',
    '.',
    './.',
  ),
  fc.string({ maxLength: 60 }),
);

describe('resolve — under root, or it throws. No third outcome.', () => {
  it('never returns a path outside root, for any input', () => {
    fc.assert(
      fc.property(hostile, (input) => {
        let out: string;
        try {
          out = sandbox.resolve(input);
        } catch {
          return; // throwing is the other permitted outcome
        }
        // If it returned, containment is not negotiable.
        expect(isContained(out)).toBe(true);
      }),
      { numRuns: 5000 },
    );
  });

  it('always returns an absolute path when it returns at all', () => {
    fc.assert(
      fc.property(hostile, (input) => {
        let out: string;
        try {
          out = sandbox.resolve(input);
        } catch {
          return;
        }
        expect(path.isAbsolute(out)).toBe(true);
      }),
      { numRuns: 3000 },
    );
  });

  // Traversal that actually escapes must throw, not merely be normalised into
  // something harmless — an escape that returns a "safe-looking" path would
  // silently redirect the agent's write to the wrong file.
  it('throws on any input whose normalised form escapes root', () => {
    fc.assert(
      fc.property(pathish, (input) => {
        const escapes = !isContained(path.resolve(ROOT, input));
        if (escapes) expect(() => sandbox.resolve(input)).toThrow();
      }),
      { numRuns: 5000 },
    );
  });

  // Containment must not depend on how many times the path has been through
  // the function — a fixed point that drifts outward would be exploitable.
  it('is idempotent: re-resolving a contained result stays contained', () => {
    fc.assert(
      fc.property(pathish, (input) => {
        let once: string;
        try {
          once = sandbox.resolve(input);
        } catch {
          return;
        }
        const rel = path.relative(ROOT, once);
        expect(isContained(sandbox.resolve(rel))).toBe(true);
      }),
      { numRuns: 3000 },
    );
  });

  it('is total in the sense that matters — every input reaches a decision', () => {
    fc.assert(
      fc.property(hostile, (input) => {
        let decided = false;
        try {
          sandbox.resolve(input);
          decided = true;
        } catch {
          decided = true; // a refusal is a decision
        }
        expect(decided).toBe(true);
      }),
      { numRuns: 3000 },
    );
  });
});

// ─── The layer the lexical check cannot see ──────────────────────────────────

describe('resolveReal — a symlink is not a loophole', () => {
  let dir: string;
  let outside: string;
  let sb: WorktreeSandbox;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-prop-real-'));
    outside = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-prop-outside-'));
    await fs.writeFile(path.join(outside, 'secret.txt'), 'TOP SECRET');
    sb = WorktreeSandbox.forDir(dir, { owned: true });
    await fs.mkdir(path.join(dir, 'nested', 'deep'), { recursive: true });
    // Links pointing out of the sandbox at several depths. Lexically each of
    // these is a perfectly ordinary contained path.
    if (process.platform !== 'win32') await fs.symlink(path.join(outside, 'secret.txt'), path.join(dir, 'link-file'));
    await fs.symlink(outside, path.join(dir, 'link-dir'), 'junction');
    await fs.symlink(outside, path.join(dir, 'nested', 'link-dir'), 'junction');
    await fs.symlink(outside, path.join(dir, 'nested', 'deep', 'link-dir'), 'junction');
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  it('refuses to read through a symlink that leaves root', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('link-file', 'link-dir/secret.txt', 'nested/link-dir/secret.txt', 'nested/deep/link-dir/secret.txt'),
        async (p) => {
          await expect(sb.readFile(p)).rejects.toThrow();
        },
      ),
      { numRuns: 40 },
    );
  });

  it('refuses to write through a symlink that leaves root', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('link-dir/planted.txt', 'nested/link-dir/planted.txt', 'nested/deep/link-dir/planted.txt'),
        fc.stringMatching(/^[a-z]{0,20}$/),
        async (p, content) => {
          await expect(sb.writeFile(p, content)).rejects.toThrow();
        },
      ),
      { numRuns: 40 },
    );
    // The decisive check: nothing was planted outside, whatever the calls did.
    const leaked = await fs.readdir(outside);
    expect(leaked.sort()).toEqual(['secret.txt']);
  });

  it('still allows ordinary contained reads and writes', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[a-z][a-z0-9_-]{0,12}$/),
        fc.stringMatching(/^[a-z ]{0,40}$/),
        async (name, content) => {
          await sb.writeFile(`nested/${name}.txt`, content);
          expect(await sb.readFile(`nested/${name}.txt`)).toBe(content);
        },
      ),
      { numRuns: 60 },
    );
  });
});

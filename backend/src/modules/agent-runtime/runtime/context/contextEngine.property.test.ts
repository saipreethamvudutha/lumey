/**
 * Phase 2.1 — property-based tests for context assembly.
 *
 * `ContextEngine`'s header makes three universal claims. Each is a property,
 * so each is generated against rather than sampled:
 *
 *   1. "the system prompt is byte-identical every turn and always message[0]"
 *      — the entire mechanism behind prompt caching (Phase 1).
 *   2. "compaction never leaves an orphan `tool` message ... at the head of
 *      the kept window" — a wire-safety claim; providers reject a `tool`
 *      message with no preceding `assistant` tool call.
 *   3. compaction "must actually land under budget".
 *
 * Claim 3 is qualified in the code by a deliberate floor ("never below the
 * final message"), so the property asserts the floor, not the budget.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { ContextEngine } from './contextEngine';
import type { ChatMessage } from '../model/types';

const SYSTEM = 'SYSTEM PROMPT: persona, task, criteria, tools, rules.';
const SUMMARY_MARKER = '[Earlier progress, compacted to fit the context window]';

/**
 * Well-formed transcripts: a `tool` message only ever follows an `assistant`
 * turn that made tool calls. Generating malformed input would test the wrong
 * thing — the claim is that compaction does not CREATE an orphan.
 */
const transcript = fc
  .array(
    fc.oneof(
      fc.record({ kind: fc.constant('user' as const), text: fc.stringMatching(/^[a-z ]{0,120}$/) }),
      fc.record({ kind: fc.constant('say' as const), text: fc.stringMatching(/^[a-z ]{0,120}$/) }),
      fc.record({
        kind: fc.constant('callAndResult' as const),
        text: fc.stringMatching(/^[a-z ]{0,60}$/),
        results: fc.integer({ min: 1, max: 3 }),
      }),
    ),
    { maxLength: 40 },
  )
  .map((items) => {
    const out: ChatMessage[] = [];
    let n = 0;
    for (const it of items) {
      if (it.kind === 'user') out.push({ role: 'user', content: it.text || 'hi' });
      else if (it.kind === 'say') out.push({ role: 'assistant', content: it.text || 'ok' });
      else {
        const ids = Array.from({ length: it.results }, () => `c${n++}`);
        out.push({
          role: 'assistant',
          content: it.text,
          toolCalls: ids.map((id) => ({ id, name: 'read_file', arguments: '{}' })),
        });
        for (const id of ids) out.push({ role: 'tool', toolCallId: id, content: 'tool output '.repeat(20) });
      }
    }
    return out;
  });

const engine = (over: { maxTokens?: number; keepRecent?: number; toolResultCap?: number } = {}) =>
  new ContextEngine(SYSTEM, { maxTokens: 400, keepRecent: 4, toolResultCap: 200, ...over });

describe('claim 1 — prefix stability', () => {
  it('always puts the byte-identical system prompt at message[0]', async () => {
    await fc.assert(
      fc.asyncProperty(transcript, fc.integer({ min: 50, max: 4000 }), async (t, maxTokens) => {
        const out = await engine({ maxTokens }).assemble(t);
        expect(out[0].role).toBe('system');
        expect(out[0].content).toBe(SYSTEM);
      }),
      { numRuns: 600 },
    );
  });

  // The stronger form: the prefix must not drift as the transcript grows.
  // A cache hit depends on byte equality, so "equivalent" is not enough.
  it('keeps message[0] identical as the transcript grows', async () => {
    await fc.assert(
      fc.asyncProperty(transcript, async (t) => {
        const e = engine();
        const prefixes = await Promise.all(t.map((_, i) => e.assemble(t.slice(0, i + 1))));
        for (const p of prefixes) expect(p[0].content).toBe(SYSTEM);
      }),
      { numRuns: 200 },
    );
  });
});

describe('claim 2 — compaction never creates an orphan tool message', () => {
  it('never opens the kept window with a tool result', async () => {
    await fc.assert(
      fc.asyncProperty(
        transcript,
        fc.integer({ min: 50, max: 1200 }),
        fc.integer({ min: 1, max: 8 }),
        async (t, maxTokens, keepRecent) => {
          const out = await engine({ maxTokens, keepRecent }).assemble(t);
          const summaryAt = out.findIndex((m) => m.content.startsWith(SUMMARY_MARKER));
          if (summaryAt === -1) return; // no compaction happened
          const firstKept = out[summaryAt + 1];
          if (!firstKept) return; // summary was the last message
          expect(firstKept.role).not.toBe('tool');
        },
      ),
      { numRuns: 3000 },
    );
  });

  // The whole-output form of the same wire-safety rule: every `tool` message
  // that survives must still be preceded by the assistant turn that called it.
  it('never leaves a tool message without a preceding assistant tool call', async () => {
    await fc.assert(
      fc.asyncProperty(transcript, fc.integer({ min: 50, max: 1200 }), async (t, maxTokens) => {
        const out = await engine({ maxTokens }).assemble(t);
        for (let i = 0; i < out.length; i++) {
          if (out[i].role !== 'tool') continue;
          const prior = out.slice(0, i);
          const hasCaller = prior.some((m) => m.role === 'assistant' && (m.toolCalls?.length ?? 0) > 0);
          expect(hasCaller).toBe(true);
        }
      }),
      { numRuns: 3000 },
    );
  });
});

// The counterexample fast-check shrank to, pinned as a deterministic test.
// A property run is stochastic; this one case must never regress on any seed.
describe('regression — the stranded lone tool message (found by property test)', () => {
  const CASE: ChatMessage[] = [
    { role: 'assistant', content: '', toolCalls: [{ id: 'c0', name: 'read_file', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c0', content: 'tool output '.repeat(20) },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c1', content: 'tool output '.repeat(20) },
  ];

  it('does not ship a tool result whose calling assistant turn was summarized away', async () => {
    // maxTokens 50 / keepRecent 2 forces the shrink loop to the floor, which is
    // exactly where the old `> 1` guard stranded the tool message.
    const out = await new ContextEngine(SYSTEM, { maxTokens: 50, keepRecent: 2, toolResultCap: 200 }).assemble(CASE);
    const summaryAt = out.findIndex((m) => m.content.startsWith(SUMMARY_MARKER));
    expect(summaryAt).toBeGreaterThanOrEqual(0);
    expect(out[summaryAt + 1]?.role).not.toBe('tool');
  });

  it('still carries the summary, so shrinking to empty is not silent data loss', async () => {
    const out = await new ContextEngine(SYSTEM, { maxTokens: 50, keepRecent: 2, toolResultCap: 200 }).assemble(CASE);
    expect(out.some((m) => m.content.startsWith(SUMMARY_MARKER))).toBe(true);
    expect(out[0].content).toBe(SYSTEM);
  });
});

describe('claim 3 — compaction lands under budget, down to its documented floor', () => {
  it('never returns fewer than the head plus one transcript message', async () => {
    await fc.assert(
      fc.asyncProperty(transcript, fc.integer({ min: 20, max: 800 }), async (t, maxTokens) => {
        const out = await engine({ maxTokens }).assemble(t);
        if (t.length === 0) return;
        expect(out.length).toBeGreaterThanOrEqual(2); // system + at least one
      }),
      { numRuns: 1000 },
    );
  });

  it('preserves the relative order of whatever it keeps', async () => {
    await fc.assert(
      fc.asyncProperty(transcript, fc.integer({ min: 50, max: 1200 }), async (t, maxTokens) => {
        const out = await engine({ maxTokens }).assemble(t);
        const kept = out.filter((m) => m.role !== 'system');
        // Every kept message appears in the original order (contents may be
        // clipped, so compare by a stable prefix).
        const key = (m: ChatMessage) => `${m.role}:${m.content.slice(0, 24)}`;
        const originalKeys = t.map(key);
        let cursor = -1;
        for (const m of kept) {
          const at = originalKeys.indexOf(key(m), cursor + 1);
          if (at === -1) continue; // clipped beyond recognition, or the summary
          expect(at).toBeGreaterThan(cursor);
          cursor = at;
        }
      }),
      { numRuns: 800 },
    );
  });

  it('clips any single oversized message rather than shipping it whole', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 300, max: 5000 }), fc.integer({ min: 50, max: 400 }), async (len, cap) => {
        const huge: ChatMessage[] = [
          { role: 'assistant', content: 'call', toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{}' }] },
          { role: 'tool', toolCallId: 'c1', content: 'x'.repeat(len) },
        ];
        const out = await engine({ toolResultCap: cap, maxTokens: 100_000 }).assemble(huge);
        const toolMsg = out.find((m) => m.role === 'tool');
        if (!toolMsg) return;
        if (len > cap) expect(toolMsg.content).toContain('elided');
        expect(toolMsg.content.length).toBeLessThan(len + 200);
      }),
      { numRuns: 500 },
    );
  });
});

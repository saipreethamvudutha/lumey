import { describe, it, expect } from 'vitest';
import { cosineSimilarity, rankBySimilarity, isComparable } from './vector';

describe('cosineSimilarity', () => {
  it('is 1 for identical direction, 0 for orthogonal, -1 for opposite', () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBe(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
    expect(cosineSimilarity([1, 0], [-1, 0])).toBe(-1);
  });

  it('ignores magnitude (measures angle)', () => {
    expect(cosineSimilarity([2, 0], [5, 0])).toBeCloseTo(1);
  });

  it('returns 0 for empty or mismatched-length vectors', () => {
    expect(cosineSimilarity([], [])).toBe(0);
    expect(cosineSimilarity([1, 2], [1])).toBe(0);
    expect(cosineSimilarity([0, 0], [1, 1])).toBe(0);
  });
});

describe('rankBySimilarity', () => {
  it('orders items by closeness to the query, highest first, capped at limit', () => {
    const ranked = rankBySimilarity(
      [1, 0],
      [
        { item: 'orthogonal', vector: [0, 1] },
        { item: 'exact', vector: [1, 0] },
        { item: 'close', vector: [0.9, 0.1] },
      ],
      2,
    );
    expect(ranked).toEqual(['exact', 'close']);
  });
});

// ─── Phase 5: "cannot compare" is not "unrelated" ───────────────────────────

describe('incomparable vectors are dropped, not scored zero', () => {
  const query = [1, 0, 0];

  it('recognises what can and cannot be compared', () => {
    expect(isComparable(query, [0, 1, 0])).toBe(true);
    expect(isComparable(query, [1, 0, 0, 0])).toBe(false); // dimension mismatch
    expect(isComparable(query, [])).toBe(false); // empty / malformed
    expect(isComparable([], [])).toBe(false);
  });

  // The scenario: a deployment changes LUMEY_EMBED_MODEL. Every stored memory
  // was embedded by the previous model, so nothing is comparable.
  it('returns nothing when no stored vector matches the query dimension', () => {
    const ranked = rankBySimilarity(
      query,
      [
        { item: 'oldest', vector: [1, 0, 0, 0] },
        { item: 'middle', vector: [0, 1, 0, 0] },
        { item: 'newest', vector: [0, 0, 1, 0] },
      ],
      3,
    );
    // Previously these all scored 0 and came back in INPUT order — neither
    // similarity nor recency, while recall reported itself as semantic. An
    // empty result is the caller's signal to fall back to recency instead.
    expect(ranked).toEqual([]);
  });

  it('drops a malformed empty embedding rather than ranking it', () => {
    const ranked = rankBySimilarity(
      query,
      [
        { item: 'broken', vector: [] },
        { item: 'good', vector: [0.9, 0.1, 0] },
      ],
      5,
    );
    expect(ranked).toEqual(['good']);
  });

  it('does not let incomparable vectors displace genuinely-scored ones', () => {
    const ranked = rankBySimilarity(
      query,
      [
        { item: 'wrong-dims-a', vector: [1, 0, 0, 0] },
        { item: 'wrong-dims-b', vector: [1, 0, 0, 0] },
        { item: 'best', vector: [1, 0, 0] },
        { item: 'worse', vector: [0.2, 0.9, 0] },
      ],
      2,
    );
    // With zero-scored padding, `limit: 2` could return two useless entries.
    expect(ranked).toEqual(['best', 'worse']);
  });

  it('still ranks normally when everything is comparable', () => {
    const ranked = rankBySimilarity(
      query,
      [
        { item: 'far', vector: [0, 1, 0] },
        { item: 'near', vector: [0.99, 0.01, 0] },
      ],
      2,
    );
    expect(ranked).toEqual(['near', 'far']);
  });
});

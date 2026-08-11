/**
 * Vector helpers for semantic similarity. Cosine similarity measures the *angle*
 * between two embedding vectors (1 = same meaning, 0 = unrelated), independent of
 * magnitude — the standard relevance score for RAG retrieval.
 */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * Can these two vectors be meaningfully compared at all?
 *
 * `cosineSimilarity` returns 0 for three different situations: genuinely
 * unrelated vectors, an empty/malformed embedding, and a DIMENSION MISMATCH.
 * Only the first is a similarity score; the other two are "no answer" wearing a
 * score's clothing.
 *
 * The mismatch is not hypothetical — it is what every stored memory looks like
 * the moment a deployment changes `LUMEY_EMBED_MODEL` (768-dim `nomic-embed-text`
 * to a 1536-dim model, say). Every prior memory then scores 0, the ranking
 * collapses to input order, and the system goes on reporting semantic recall as
 * active.
 */
export function isComparable(a: readonly number[], b: readonly number[]): boolean {
  return a.length > 0 && a.length === b.length;
}

/**
 * Rank items by cosine similarity of their vector to the query; highest first.
 *
 * Incomparable vectors are DROPPED rather than ranked at zero. Ranking them
 * would let them pad the result set and displace genuinely-scored memories,
 * turning "I cannot compare these" into "these are unrelated but here they are".
 * An empty result is the caller's signal to fall back to recency.
 */
export function rankBySimilarity<T>(
  query: readonly number[],
  items: readonly { item: T; vector: readonly number[] }[],
  limit: number,
): T[] {
  return items
    .filter(({ vector }) => isComparable(query, vector))
    .map(({ item, vector }) => ({ item, score: cosineSimilarity(query, vector) }))
    .sort((x, y) => y.score - x.score)
    .slice(0, limit)
    .map((s) => s.item);
}

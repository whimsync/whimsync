import type { RetrievalStrategy } from "@whimsync/core";

/**
 * Step 4c helpers shared by the Postgres retriever and in-memory retrievers
 * (whimsync-evals): which signals a strategy uses, and reciprocal-rank
 * fusion of the ranked id lists.
 */

export function retrievalSignals(strategy: RetrievalStrategy) {
  return {
    vector: true,
    bm25: true,
    recent: strategy === "hybrid_recent",
  };
}

/**
 * Fuses ranked id lists: score(id) = sum 1 / (k + rank). `pinned` ids (recent
 * same-source claims) are appended after the fused top-K when missing, so
 * they never push out a strong semantic/keyword match.
 */
export function reciprocalRankFusion(
  lists: string[][],
  options: { k: number; topK: number; pinned?: string[] },
): string[] {
  const scores = new Map<string, number>();
  for (const list of lists) {
    list.forEach((id, rank) => {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (options.k + rank + 1));
    });
  }
  const fused = [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => id)
    .slice(0, options.topK);
  for (const id of options.pinned ?? []) {
    if (!fused.includes(id)) fused.push(id);
  }
  return fused;
}

const TOKEN_RE = /[\p{L}\p{N}][\p{L}\p{N}_.-]*/gu;
// Preserve single-digit numbers (quantities, counts) while dropping single-letter noise.
export const tokenize = (text: string) =>
  (text.toLowerCase().match(TOKEN_RE) ?? []).filter(
    (t) => t.length > 1 || /\p{N}/u.test(t),
  );

const BM25_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "that",
  "this",
  "with",
  "from",
  "are",
  "was",
  "were",
  "have",
  "has",
  "had",
  "but",
  "you",
  "your",
  "our",
  "their",
  "they",
  "them",
  "his",
  "her",
  "its",
  "will",
  "would",
  "can",
  "could",
  "should",
  "into",
  "about",
  "than",
  "then",
  "when",
  "where",
  "which",
  "what",
  "who",
  "been",
  "being",
]);

function informativeTerms(text: string): string[] {
  const cleaned = tokenize(text)
    .map((t) => t.replace(/[._-]+$/g, ""))
    .filter((t) => t.length > 1 || /\p{N}/u.test(t));
  const unique = [...new Set(cleaned)];
  if (unique.length === 0) return [];
  const informative = unique.filter((t) => !BM25_STOPWORDS.has(t));
  return informative.length > 0 ? informative : unique;
}

/**
 * Normalizes episode text into a deduplicated, bounded term string for
 * ParadeDB BM25 (`|||`) so punctuation or long multi-chunk units do not bloat
 * Tantivy disjunction clauses. Preserves negation ("not") and digits.
 */
export function bm25QueryText(text: string, maxTerms = 128): string {
  return informativeTerms(text).slice(0, maxTerms).join(" ");
}

/**
 * Builds a bounded BM25 query by allocating the term budget round-robin across
 * a unit's chunks so informative terms near the tail of the unit are not dropped.
 */
export function bm25QueryTextFromChunks(
  chunks: string[],
  maxTerms = 128,
): string {
  if (chunks.length <= 1) return bm25QueryText(chunks[0] ?? "", maxTerms);
  const perChunk = chunks.map((chunk) => informativeTerms(chunk));
  const selected: string[] = [];
  const seen = new Set<string>();
  const cursors = new Array<number>(perChunk.length).fill(0);

  while (selected.length < maxTerms) {
    let added = false;
    for (let i = 0; i < perChunk.length && selected.length < maxTerms; i++) {
      const terms = perChunk[i] as string[];
      let idx = cursors[i] as number;
      while (idx < terms.length && seen.has(terms[idx] as string)) idx++;
      if (idx < terms.length) {
        const term = terms[idx] as string;
        seen.add(term);
        selected.push(term);
        cursors[i] = idx + 1;
        added = true;
      } else {
        cursors[i] = terms.length;
      }
    }
    if (!added) break;
  }
  return selected.join(" ");
}

/**
 * Mean-pools non-empty vectors of identical dimension and returns an
 * L2-normalized vector, or `null` when no valid vector is present.
 */
export function meanPoolNormalized(
  vectors: (number[] | null | undefined)[],
): number[] | null {
  const valid = vectors.filter(
    (v): v is number[] => Array.isArray(v) && v.length > 0,
  );
  if (valid.length === 0) return null;
  const dims = (valid[0] as number[]).length;
  const sum = new Array<number>(dims).fill(0);
  let count = 0;
  for (const vec of valid) {
    if (vec.length !== dims) continue;
    count++;
    for (let i = 0; i < dims; i++) {
      sum[i] = (sum[i] as number) + (vec[i] as number);
    }
  }
  if (count === 0) return null;
  let normSq = 0;
  for (let i = 0; i < dims; i++) {
    const avg = (sum[i] as number) / count;
    sum[i] = avg;
    normSq += avg * avg;
  }
  const norm = Math.sqrt(normSq);
  if (!Number.isFinite(norm) || norm === 0) return null;
  return sum.map((v) => v / norm);
}

/** Okapi BM25 over in-memory documents (used where ParadeDB is not available). */
export function bm25Rank(
  query: string,
  docs: { id: string; text: string }[],
  options: { k1?: number; b?: number } = {},
): string[] {
  const k1 = options.k1 ?? 1.2;
  const b = options.b ?? 0.75;
  const terms = [...new Set(tokenize(query))];
  const tokenized = docs.map((d) => tokenize(d.text));
  const avg =
    tokenized.reduce((s, t) => s + t.length, 0) / Math.max(1, docs.length);
  const df = new Map<string, number>();
  for (const tokens of tokenized) {
    for (const t of new Set(tokens)) df.set(t, (df.get(t) ?? 0) + 1);
  }
  return docs
    .map((doc, i) => {
      const tokens = tokenized[i] as string[];
      let score = 0;
      for (const term of terms) {
        const tf = tokens.filter((t) => t === term).length;
        if (!tf) continue;
        const n = df.get(term) ?? 0;
        const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
        score +=
          (idf * tf * (k1 + 1)) /
          (tf + k1 * (1 - b + (b * tokens.length) / avg));
      }
      return { id: doc.id, score };
    })
    .filter((d) => d.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((d) => d.id);
}

/**
 * Merges per-chunk cosine hit lists into each claim's closest (minimum)
 * cosine distance so a strong match on any single chunk survives multi-topic units.
 */
export function mergePerChunkVectorDistances(
  hitLists: readonly (readonly { id: string; distance: number }[])[],
): Map<string, number> {
  const best = new Map<string, number>();
  for (const list of hitLists) {
    for (const hit of list) {
      const prev = best.get(hit.id);
      if (prev === undefined || hit.distance < prev) {
        best.set(hit.id, hit.distance);
      }
    }
  }
  return best;
}

/**
 * Merges per-chunk cosine hit lists by each claim's closest (minimum) distance
 * so a strong match on any single chunk survives multi-topic units.
 */
export function mergePerChunkVectorHits(
  hitLists: readonly (readonly { id: string; distance: number }[])[],
  limit: number,
): string[] {
  if (limit <= 0) return [];
  return [...mergePerChunkVectorDistances(hitLists).entries()]
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([id]) => id);
}

/**
 * Merges per-chunk BM25 id lists into each claim's best (minimum) 0-based rank
 * so every chunk keeps its own keyword budget instead of blurring round-robin.
 */
export function mergePerChunkBm25Ranks(
  rankLists: readonly (readonly string[])[],
): Map<string, number> {
  const best = new Map<string, number>();
  for (const list of rankLists) {
    for (let rank = 0; rank < list.length; rank++) {
      const id = list[rank] as string;
      const prev = best.get(id);
      if (prev === undefined || rank < prev) {
        best.set(id, rank);
      }
    }
  }
  return best;
}

/**
 * Ranks consolidation candidates with the same hybrid scoring as end retrieval:
 * cosine similarity plus a bounded decaying BM25 bonus (`+0.03` max at rank 0),
 * so weak lexical hits cannot crowd out strong semantic matches. Missing `pinned`
 * ids (workspace-recent active claims) are appended after `topK`.
 */
export function rankHybridCandidates(
  vectorDistances: ReadonlyMap<string, number>,
  bm25Ranks: ReadonlyMap<string, number>,
  topK: number,
  pinned: readonly string[] = [],
): string[] {
  if (topK <= 0) return [];
  const allIds = new Set([...vectorDistances.keys(), ...bm25Ranks.keys()]);
  const ranked = [...allIds]
    .map((id) => {
      const distance = vectorDistances.get(id);
      const similarity =
        distance === undefined ? 0 : Math.max(0, Math.min(1, 1 - distance));
      const rank = bm25Ranks.get(id);
      const bonus = rank === undefined ? 0 : (0.03 * 10) / (10 + rank);
      return { id, score: similarity + bonus, similarity };
    })
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.similarity - a.similarity ||
        a.id.localeCompare(b.id),
    )
    .slice(0, topK)
    .map((x) => x.id);
  for (const id of pinned) {
    if (!ranked.includes(id)) ranked.push(id);
  }
  return ranked;
}

/** Rerank a bounded BM25 shortlist by the strongest line overlap. Never scan the workspace. */
export function balanceCandidates(
  base: string[],
  recent: string[],
  docs: { id: string; content: string }[],
  passages: string[],
  topK: number,
): string[] {
  const slots = Math.min(5, Math.floor(topK / 5));
  if (!slots || !docs.length) return base;
  const words = (s: string) =>
    new Set(s.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []);
  const postings = new Map<string, number[]>();
  const sizes = docs.map(({ content }, i) => {
    const terms = words(content);
    for (const term of terms) {
      const ids = postings.get(term) ?? [];
      ids.push(i);
      postings.set(term, ids);
    }
    return terms.size;
  });
  const scores = new Float64Array(docs.length);
  for (const passage of passages)
    for (const line of passage.split("\n")) {
      const terms = words(line);
      const hits = new Map<number, number>();
      for (const word of terms) {
        const ids = postings.get(word);
        if (!ids) continue;
        const weight = Math.log((docs.length + 1) / ids.length);
        for (const i of ids) hits.set(i, (hits.get(i) ?? 0) + weight);
      }
      for (const [i, sum] of hits)
        scores[i] = Math.max(
          scores[i] ?? 0,
          sum / Math.sqrt((sizes[i] ?? 1) * terms.size),
        );
    }
  const extra = docs
    .map(({ id }, i) => ({ id, score: scores[i] ?? 0 }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, slots)
    .map((x) => x.id);
  if (!extra.length) return base;
  const chosen = new Set(recent);
  for (const id of [...base.slice(0, topK - slots), ...extra, ...base]) {
    if (chosen.size >= base.length) break;
    chosen.add(id);
  }
  return [
    ...new Set([...base.slice(0, topK - slots), ...extra, ...base]),
  ].filter((id) => chosen.has(id));
}

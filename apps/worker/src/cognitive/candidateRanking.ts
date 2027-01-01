/**
 * Merges per-chunk cosine hit lists by each claim's closest (minimum) distance
 * so a strong match on any single chunk survives multi-topic units.
 */
export function mergePerChunkVectorHits(
  hitLists: readonly (readonly { id: string; distance: number }[])[],
  limit: number,
): string[] {
  if (limit <= 0) return [];
  const best = new Map<string, number>();
  for (const list of hitLists) {
    for (const hit of list) {
      const prev = best.get(hit.id);
      if (prev === undefined || hit.distance < prev) {
        best.set(hit.id, hit.distance);
      }
    }
  }
  return [...best.entries()]
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([id]) => id);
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

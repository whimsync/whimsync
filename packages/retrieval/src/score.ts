import { and, db, eq, inArray, schema, sql } from "@whimsync/db";
import type { SearchCandidates } from "./search";

/** Reuse HNSW distances. Only fetch distances for lexical-only candidates. */
export async function scoreCandidates(
  candidates: SearchCandidates,
  distances: Map<string, number>,
  workspaceId: string,
  embedding: number[],
  lexical: boolean,
) {
  const scores = new Map<string, number>();
  const vector = JSON.stringify(embedding);
  await Promise.all(
    (["claim", "chunk"] as const).map(async (kind) => {
      const table = kind === "claim" ? schema.memoryClaims : schema.chunks;
      const ids = candidates[`${kind}Bm25`];
      const missing = ids.filter((id) => !distances.has(`${kind}:${id}`));
      if (missing.length) {
        const rows = await db
          .select({
            id: table.id,
            distance: sql<
              number | null
            >`${table.embedding} <=> ${vector}::vector`,
          })
          .from(table)
          .where(
            and(eq(table.workspaceId, workspaceId), inArray(table.id, missing)),
          );
        for (const row of rows)
          if (row.distance !== null)
            distances.set(`${kind}:${row.id}`, row.distance);
      }
      const ranks = new Map(ids.map((id, j) => [id, j]));
      for (const id of new Set([
        ...ids,
        ...candidates[`${kind}Vector`].map((x) => x.id),
      ])) {
        const key = `${kind}:${id}`,
          rank = ranks.get(id);
        const similarity = Math.max(
          0,
          Math.min(1, 1 - (distances.get(key) ?? 1)),
        );
        scores.set(
          key,
          similarity +
            (lexical && rank !== undefined ? (0.03 * 10) / (10 + rank) : 0),
        );
      }
    }),
  );
  return scores;
}

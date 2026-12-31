import {
  and,
  db,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  or,
  schema,
  sql,
} from "@whimsync/db";
import { claimFilterConditions, type SearchFilters } from "./filters";
import { bm25QueryText } from "./ranking";
import { type VectorHit, withIterativeScan } from "./vectorScan";

/**
 * By default, only active claims not past `forget_after`.
 * `status = 'active'` also matches the partial HNSW and BM25 indexes.
 */
export function retrievableClaims(workspaceId: string, includeExpired = false) {
  if (includeExpired)
    return and(
      eq(schema.memoryClaims.workspaceId, workspaceId),
      inArray(schema.memoryClaims.status, ["active", "expired"]),
    );
  return and(
    eq(schema.memoryClaims.workspaceId, workspaceId),
    eq(schema.memoryClaims.status, "active"),
    or(
      isNull(schema.memoryClaims.forgetAfter),
      gt(schema.memoryClaims.forgetAfter, sql`now()`),
    ),
  );
}

/**
 * Nearest eligible claims with their cosine distance. Repeats the partial HNSW
 * predicate and orders by the bare `<=>` expression so the index serves it.
 */
export async function claimVectorHits(params: {
  workspaceId: string;
  queryEmbedding: number[];
  limit: number;
  filters?: SearchFilters;
}): Promise<VectorHit[]> {
  const query = JSON.stringify(params.queryEmbedding);
  const distance = sql<number>`${schema.memoryClaims.embedding} <=> ${query}::vector`;
  return withIterativeScan((tx) =>
    tx
      .select({ id: schema.memoryClaims.id, distance })
      .from(schema.memoryClaims)
      .where(
        and(
          retrievableClaims(params.workspaceId, params.filters?.includeExpired),
          isNotNull(schema.memoryClaims.embedding),
          ...claimFilterConditions(params.filters),
        ),
      )
      .orderBy(distance)
      .limit(params.limit),
  );
}

/** Ids of `claimVectorHits`, in the same order. */
export async function vectorCandidateIds(
  params: Parameters<typeof claimVectorHits>[0],
): Promise<string[]> {
  return (await claimVectorHits(params)).map((hit) => hit.id);
}

/** Eligible claims ranked by ParadeDB BM25 (`|||`) over `content`. */
export async function bm25CandidateIds(params: {
  workspaceId: string;
  queryText: string;
  /** Prepared BM25 term string, used instead of `queryText`. */
  bm25Query?: string;
  limit: number;
  filters?: SearchFilters;
}): Promise<string[]> {
  const query = params.bm25Query ?? bm25QueryText(params.queryText);
  if (!query) return [];
  const rows = await db
    .select({ id: schema.memoryClaims.id })
    .from(schema.memoryClaims)
    .where(
      and(
        // The partial ParadeDB index covers active rows only. Archived rows enter via vectors.
        params.filters?.includeExpired
          ? and(
              eq(schema.memoryClaims.workspaceId, params.workspaceId),
              eq(schema.memoryClaims.status, "active"),
            )
          : retrievableClaims(params.workspaceId),
        sql`${schema.memoryClaims.content} ||| ${query}`,
        ...claimFilterConditions(params.filters),
      ),
    )
    .orderBy(sql`pdb.score(${schema.memoryClaims.id}) DESC`)
    .limit(params.limit);
  return rows.map((r) => r.id);
}

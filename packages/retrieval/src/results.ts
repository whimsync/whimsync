import { and, db, eq, inArray, schema, sql } from "@whimsync/db";
import { retrievableChunks } from "./chunkSearch";
import { retrievableClaims } from "./claimSearch";

/** One search result: a memory claim or a chunk of source text. */
export interface SearchResult {
  related?: Array<
    Pick<SearchResult, "id" | "sourceId" | "content" | "occurredAt"> & {
      relation:
        | typeof schema.memoryRelationships.$inferSelect.relation
        | "EVIDENCE";
      direction: "incoming" | "outgoing";
      status: "active" | "expired" | "superseded";
      forgetAfter: Date | null;
    }
  >;
  type: "claim" | "chunk";
  id: string;
  sourceId: string;
  sourceTitle: string | null;
  content: string;
  /** Fused rank score. Only its order is meaningful. */
  score: number;
  /** Cosine similarity to the query, 0-1. Null without a query embedding. */
  similarity: number | null;
  metadata: Record<string, unknown>;
  occurredAt: Date | null;
  /** Present on claims when expired results were requested. */
  temporal?: { status: "active" | "expired"; forgetAfter: Date | null };
  createdAt: Date;
  /** Some, but not all, claims taken from this chunk are out of date. */
  hasOutdatedFacts: boolean;
}

export type LoadedRow = Omit<SearchResult, "score">;

type EmbeddingColumn =
  | typeof schema.memoryClaims.embedding
  | typeof schema.chunks.embedding;

type IdColumn = typeof schema.memoryClaims.id | typeof schema.chunks.id;

/**
 * Cosine distance to the query for rows missing a precomputed vector distance.
 * Skips sending the query vector when degraded or when every id already has one.
 */
function distanceExpr(
  column: EmbeddingColumn,
  idColumn: IdColumn,
  ids: string[],
  queryEmbedding: number[] | null,
  knownDistances?: Map<string, number>,
) {
  if (!queryEmbedding) return sql<number | null>`NULL::float8`;
  const missingIds = ids.filter((id) => !knownDistances?.has(id));
  if (missingIds.length === 0) return sql<number | null>`NULL::float8`;
  const distance = sql<
    number | null
  >`${column} <=> ${JSON.stringify(queryEmbedding)}::vector`;
  if (missingIds.length === ids.length) return distance;
  return sql<
    number | null
  >`CASE WHEN ${inArray(idColumn, missingIds)} THEN ${distance} ELSE NULL::float8 END`;
}

const toSimilarity = (distance: number | null) =>
  distance === null ? null : Math.min(1, Math.max(0, 1 - distance));

/** Loads claims by id, rechecking that they are still retrievable. */
export async function loadClaims(params: {
  workspaceId: string;
  ids: string[];
  includeExpired?: boolean;
  queryEmbedding: number[] | null;
  knownDistances?: Map<string, number>;
}): Promise<LoadedRow[]> {
  if (params.ids.length === 0) return [];
  const c = schema.memoryClaims;
  const rows = await db
    .select({
      id: c.id,
      sourceId: c.sourceId,
      sourceTitle: schema.sources.title,
      content: c.content,
      distance: distanceExpr(
        c.embedding,
        c.id,
        params.ids,
        params.queryEmbedding,
        params.knownDistances,
      ),
      metadata: c.metadata,
      occurredAt: c.occurredAt,
      ...(params.includeExpired
        ? {
            effectiveStatus: sql<
              "active" | "expired"
            >`case when ${c.status} = 'expired' or ${c.forgetAfter} <= now() then 'expired' else 'active' end`,
            forgetAfter: c.forgetAfter,
          }
        : {}),
      createdAt: c.recordedAt,
    })
    .from(c)
    .innerJoin(schema.sources, eq(schema.sources.id, c.sourceId))
    .where(
      and(
        retrievableClaims(params.workspaceId, params.includeExpired),
        inArray(c.id, params.ids),
      ),
    );
  return rows.map(({ distance, effectiveStatus, forgetAfter, ...row }) => ({
    ...(effectiveStatus
      ? {
          temporal: {
            status: effectiveStatus,
            forgetAfter: forgetAfter ?? null,
          },
        }
      : {}),
    type: "claim",
    ...row,
    similarity: toSimilarity(params.knownDistances?.get(row.id) ?? distance),
    hasOutdatedFacts: false,
  }));
}

/**
 * Whether the claims citing each chunk are current, outdated or both. Pending
 * claims are ignored, and chunks no claim cites are absent.
 */
async function citedClaimStates(workspaceId: string, chunkIds: string[]) {
  const c = schema.memoryClaims;
  const expired = sql`coalesce(${c.forgetAfter} <= now(), false)`;
  const rows = await db
    .select({
      chunkId: schema.evidence.chunkId,
      current: sql<boolean>`bool_or(${c.status} = 'active' AND NOT ${expired})`,
      outdated: sql<boolean>`bool_or(${c.status} <> 'active' OR ${expired})`,
    })
    .from(schema.evidence)
    .innerJoin(c, eq(c.id, schema.evidence.claimId))
    .where(
      and(
        eq(c.workspaceId, workspaceId),
        inArray(c.status, ["active", "superseded", "retracted", "expired"]),
        inArray(schema.evidence.chunkId, chunkIds),
      ),
    )
    .groupBy(schema.evidence.chunkId);
  return new Map(rows.map((row) => [row.chunkId, row]));
}

/**
 * Loads chunks by id, so a replaced or expired claim does not come back through
 * the text it was taken from: chunks whose claims are all outdated are dropped,
 * and those with only some are flagged. This covers cited chunks only. Another
 * chunk repeating the same fact is still returned.
 */
function withMissingAncestors(
  text: string,
  headingPath: string | null,
): string {
  if (!headingPath?.includes(" > ")) return text;
  const missing = headingPath
    .split(" > ")
    .slice(0, -1)
    .filter((h) => !text.includes(h));
  return missing.length ? `${missing.join(" > ")}\n\n${text}` : text;
}

export async function loadChunks(params: {
  workspaceId: string;
  ids: string[];
  queryEmbedding: number[] | null;
  knownDistances?: Map<string, number>;
}): Promise<LoadedRow[]> {
  if (params.ids.length === 0) return [];
  const c = schema.chunks;
  const [rows, states] = await Promise.all([
    db
      .select({
        id: c.id,
        sourceId: c.sourceId,
        sourceTitle: schema.sources.title,
        content: c.rawText,
        headingPath: c.headingPath,
        distance: distanceExpr(
          c.embedding,
          c.id,
          params.ids,
          params.queryEmbedding,
          params.knownDistances,
        ),
        metadata: schema.sources.metadata,
        createdAt: c.createdAt,
      })
      .from(c)
      .innerJoin(schema.sources, eq(schema.sources.id, c.sourceId))
      .where(
        and(retrievableChunks(params.workspaceId), inArray(c.id, params.ids)),
      ),
    citedClaimStates(params.workspaceId, params.ids),
  ]);
  return rows.flatMap(({ distance, headingPath, content, ...row }) => {
    const state = states.get(row.id);
    if (state?.outdated && !state.current) return [];
    return [
      {
        type: "chunk" as const,
        ...row,
        content: withMissingAncestors(content, headingPath),
        similarity: toSimilarity(
          params.knownDistances?.get(row.id) ?? distance,
        ),
        occurredAt: null,
        hasOutdatedFacts: state?.outdated ?? false,
      },
    ];
  });
}

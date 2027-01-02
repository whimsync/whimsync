import crypto from "node:crypto";
import type {
  CandidateClaim,
  CandidateRelation,
  CognitiveExtractionResult,
  DreamingConfig,
  ExtractedClaimWithEmbedding,
} from "@whimsync/core";
import {
  and,
  asc,
  db,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  schema,
  sql,
} from "@whimsync/db";
import {
  bm25CandidateIds,
  bm25QueryText,
  claimVectorHits,
  retrievableClaims,
  retrievalSignals,
} from "@whimsync/retrieval";
import {
  mergePerChunkBm25Ranks,
  mergePerChunkVectorDistances,
  rankHybridCandidates,
} from "../cognitive/candidateRanking";
import { generateTextEmbeddingsBatch } from "./embeddingService";

/** Parses an LLM-provided ISO date; anything unparseable becomes null. */
export function parseOccurredAt(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

const candidateColumns = {
  id: schema.memoryClaims.id,
  content: schema.memoryClaims.content,
  kind: schema.memoryClaims.kind,
  occurredAt: schema.memoryClaims.occurredAt,
  recordedAt: schema.memoryClaims.recordedAt,
  forgetAfter: schema.memoryClaims.forgetAfter,
};

const MAX_PER_CHUNK_QUERIES = 16;
const MAX_RELATIONS_PER_CANDIDATE = 3;
const RELATION_PRIORITY: Record<CandidateRelation["relation"], number> = {
  UPDATES: 0,
  CONTRADICTS: 1,
  EXTENDS: 2,
  DERIVES: 3,
};

/** The workspace's most recent active, non-expired claims (bridges cross-session updates). */
export async function recentWorkspaceCandidateIds(params: {
  workspaceId: string;
  limit: number;
}): Promise<string[]> {
  const rows = await db
    .select({ id: schema.memoryClaims.id })
    .from(schema.memoryClaims)
    .where(retrievableClaims(params.workspaceId))
    .orderBy(desc(schema.memoryClaims.recordedAt), schema.memoryClaims.id)
    .limit(params.limit);
  return rows.map((r) => r.id);
}

function sampleItems<T>(items: T[]): T[] {
  if (items.length <= MAX_PER_CHUNK_QUERIES) return items;
  const step = (items.length - 1) / (MAX_PER_CHUNK_QUERIES - 1);
  return Array.from(
    { length: MAX_PER_CHUNK_QUERIES },
    (_, i) => items[Math.round(i * step)] as T,
  );
}

async function attachCandidateRelations(
  workspaceId: string,
  ids: string[],
  byId: Map<string, CandidateClaim>,
): Promise<void> {
  if (ids.length === 0) return;
  const idSet = new Set(ids);
  const m = schema.memoryRelationships;
  const c = schema.memoryClaims;
  const fields = {
    id: c.id,
    content: c.content,
    occurredAt: c.occurredAt,
    status: c.status,
    relation: m.relation,
  };
  const [outgoing, incoming] = await Promise.all([
    db
      .select({ ...fields, anchor: m.sourceClaimId })
      .from(m)
      .innerJoin(c, eq(c.id, m.targetClaimId))
      .where(
        and(
          eq(m.workspaceId, workspaceId),
          eq(c.workspaceId, workspaceId),
          isNull(m.invalidAt),
          isNull(m.txExpiredAt),
          inArray(m.sourceClaimId, ids),
          // Allow superseded priors only on outgoing UPDATES history edges;
          // never expose retracted or pending_review claims.
          sql`(${c.status} IN ('active', 'expired') OR (${m.relation} = 'UPDATES' AND ${c.status} = 'superseded'))`,
        ),
      ),
    db
      .select({ ...fields, anchor: m.targetClaimId })
      .from(m)
      .innerJoin(c, eq(c.id, m.sourceClaimId))
      .where(
        and(
          eq(m.workspaceId, workspaceId),
          eq(c.workspaceId, workspaceId),
          isNull(m.invalidAt),
          isNull(m.txExpiredAt),
          inArray(m.targetClaimId, ids),
          inArray(c.status, ["active", "expired"]),
        ),
      ),
  ]);

  const byAnchor = new Map<string, CandidateRelation[]>();
  const add = (
    anchor: string,
    row: {
      id: string;
      content: string;
      occurredAt: Date | null;
      status: string;
      relation: CandidateRelation["relation"];
    },
    direction: "incoming" | "outgoing",
  ) => {
    if (row.id === anchor) return;
    const list = byAnchor.get(anchor) ?? [];
    if (list.some((r) => r.id === row.id && r.relation === row.relation))
      return;
    // Never send a claim's full text twice: emit only a pointer when the peer
    // is already included as a top-level candidate in this prompt.
    const status: CandidateRelation["status"] =
      row.status === "superseded"
        ? "superseded"
        : row.status === "expired"
          ? "expired"
          : "active";
    list.push(
      idSet.has(row.id)
        ? { id: row.id, relation: row.relation, direction, status }
        : {
            id: row.id,
            relation: row.relation,
            direction,
            status,
            ...(row.occurredAt ? { occurredAt: row.occurredAt } : {}),
            content:
              row.content.length > 240
                ? `${row.content.slice(0, 237)}...`
                : row.content,
          },
    );
    byAnchor.set(anchor, list);
  };
  for (const r of outgoing) add(r.anchor, r, "outgoing");
  for (const r of incoming) add(r.anchor, r, "incoming");

  for (const [anchor, list] of byAnchor) {
    const candidate = byId.get(anchor);
    if (!candidate || list.length === 0) continue;
    list.sort(
      (a, b) =>
        RELATION_PRIORITY[a.relation] - RELATION_PRIORITY[b.relation] ||
        a.id.localeCompare(b.id),
    );
    candidate.relations = list.slice(0, MAX_RELATIONS_PER_CANDIDATE);
  }
}

/**
 * Candidate prior claims for one consolidation unit:
 * - Active, non-expired claims only (future `forgetAfter` included; past-due excluded).
 * - Per-chunk vector HNSW (min cosine distance) and per-chunk BM25 (best rank),
 *   combined with end retrieval's `similarity + bounded BM25 bonus` scoring so
 *   weak lexical matches never displace strong semantic candidates.
 * - Workspace-level recent active claims appended after `topK`.
 * - Hydrates `occurredAt`, optional `forgetAfter`, and deduped `relations`
 *   (no `priorEvidence` hydration).
 */
export async function fetchCandidateClaims(params: {
  workspaceId: string;
  sourceId: string;
  queryText: string;
  passages?: string[];
  /** Optional pre-built BM25 query (used only when `passages` is empty). */
  bm25Query?: string;
  /** Single query embedding for vector similarity search (fallback). */
  queryEmbedding?: number[];
  /** Per-chunk Stage 3 embeddings queried individually and merged by min distance. */
  queryEmbeddings?: number[][];
  retrieval: DreamingConfig["retrieval"];
}): Promise<CandidateClaim[]> {
  const { retrieval } = params;
  if (retrieval.topK === 0) return [];
  const signals = retrievalSignals(retrieval.strategy);
  const vectors = params.queryEmbeddings?.length
    ? sampleItems(params.queryEmbeddings)
    : params.queryEmbedding
      ? [params.queryEmbedding]
      : [];
  if (signals.vector && vectors.length === 0) {
    throw new Error(
      `Retrieval strategy '${retrieval.strategy}' needs a query embedding.`,
    );
  }
  const chunkQueries = params.passages?.length
    ? sampleItems(params.passages)
        .map((p) => bm25QueryText(p))
        .filter(Boolean)
    : [params.bm25Query ?? bm25QueryText(params.queryText)].filter(Boolean);

  const [vectorDistances, bm25Ranks, recentIds] = await Promise.all([
    signals.vector
      ? Promise.all(
          vectors.map((queryEmbedding) =>
            claimVectorHits({
              workspaceId: params.workspaceId,
              queryEmbedding,
              limit: retrieval.topK,
            }),
          ),
        ).then((hitLists) => mergePerChunkVectorDistances(hitLists))
      : Promise.resolve(new Map<string, number>()),
    signals.bm25 && chunkQueries.length > 0
      ? Promise.all(
          chunkQueries.map((bm25Query) =>
            bm25CandidateIds({
              workspaceId: params.workspaceId,
              queryText: "",
              bm25Query,
              limit: retrieval.topK,
            }),
          ),
        ).then((rankLists) => mergePerChunkBm25Ranks(rankLists))
      : Promise.resolve(new Map<string, number>()),
    signals.recent && retrieval.recentK > 0
      ? recentWorkspaceCandidateIds({
          workspaceId: params.workspaceId,
          limit: retrieval.recentK,
        })
      : Promise.resolve([] as string[]),
  ]);

  // Fill exact cosine distances for BM25-only hits so they compete on the same
  // similarity scale as vector hits instead of defaulting to 0.
  const missingDistanceIds = [...bm25Ranks.keys()].filter(
    (id) => !vectorDistances.has(id),
  );
  if (vectors.length > 0 && missingDistanceIds.length > 0) {
    const distanceExpr =
      vectors.length === 1
        ? sql<
            number | null
          >`${schema.memoryClaims.embedding} <=> ${JSON.stringify(vectors[0])}::vector`
        : sql<number | null>`least(${sql.join(
            vectors.map(
              (v) =>
                sql`${schema.memoryClaims.embedding} <=> ${JSON.stringify(v)}::vector`,
            ),
            sql`, `,
          )})`;
    const distRows = await db
      .select({ id: schema.memoryClaims.id, distance: distanceExpr })
      .from(schema.memoryClaims)
      .where(
        and(
          retrievableClaims(params.workspaceId),
          isNotNull(schema.memoryClaims.embedding),
          inArray(schema.memoryClaims.id, missingDistanceIds),
        ),
      );
    for (const row of distRows) {
      if (row.distance !== null) vectorDistances.set(row.id, row.distance);
    }
  }

  const ids = rankHybridCandidates(
    vectorDistances,
    bm25Ranks,
    retrieval.topK,
    recentIds,
  );
  if (ids.length === 0) return [];

  const rows = await db
    .select(candidateColumns)
    .from(schema.memoryClaims)
    .where(
      and(
        retrievableClaims(params.workspaceId),
        inArray(schema.memoryClaims.id, ids),
      ),
    );
  const byId = new Map<string, CandidateClaim>(
    rows.map((r) => [
      r.id,
      {
        id: r.id,
        content: r.content,
        kind: r.kind,
        ...(r.occurredAt ? { occurredAt: r.occurredAt } : {}),
        recordedAt: r.recordedAt,
        ...(r.forgetAfter ? { forgetAfter: r.forgetAfter } : {}),
      },
    ]),
  );
  await attachCandidateRelations(params.workspaceId, ids, byId);
  return ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
}

/**
 * Embeds the proposed claims in one batch call and writes them as
 * `pending_review` rows of the source, with inline embeddings and the
 * source's metadata. The metadata is read here, under a lock an append's
 * metadata update waits for, because it may have changed since the run began.
 */
export async function persistPendingClaims(params: {
  orgId: string;
  workspaceId: string;
  sourceId: string;
  claims: CognitiveExtractionResult["claims"];
}): Promise<ExtractedClaimWithEmbedding[]> {
  if (params.claims.length === 0) {
    return [];
  }

  const embeddings = await generateTextEmbeddingsBatch(
    params.claims.map((c) => c.content),
  );

  const extractedClaims: ExtractedClaimWithEmbedding[] = params.claims.map(
    (claim, i) => ({
      id: crypto.randomUUID(),
      tempId: claim.tempId,
      content: claim.content,
      kind: claim.kind,
      confidence: claim.confidence,
      categories: claim.categories,
      occurredAt: parseOccurredAt(claim.occurredAt),
      forgetAfter: parseOccurredAt(claim.forgetAfter),
      embedding: embeddings[i],
    }),
  );

  await db.transaction(async (tx) => {
    const [source] = await tx
      .select({ metadata: schema.sources.metadata })
      .from(schema.sources)
      .where(eq(schema.sources.id, params.sourceId))
      .for("share");
    if (!source) throw new Error(`Source not found: ${params.sourceId}`);
    await tx.insert(schema.memoryClaims).values(
      extractedClaims.map((claim) => ({
        id: claim.id,
        orgId: params.orgId,
        workspaceId: params.workspaceId,
        sourceId: params.sourceId,
        content: claim.content,
        kind: claim.kind,
        status: "pending_review" as const,
        confidence: claim.confidence,
        categories: claim.categories,
        metadata: source.metadata,
        embedding: claim.embedding,
        occurredAt: claim.occurredAt,
        forgetAfter: claim.forgetAfter,
      })),
    );
  });

  return extractedClaims;
}

/**
 * Deletes claims written by `persistPendingClaims` that are still
 * `pending_review`, so a unit whose mutation commit failed leaves no rows
 * behind for its retry to duplicate. Claims already activated are kept.
 *
 * Runs in one transaction that participates in the claim-locking protocol:
 * it takes the source's shared lock first, as `persistPendingClaims` and an
 * append's metadata sync do, then prelocks the affected claim rows in
 * ascending ID order, as the mutation engine does. Without the prelock, the
 * `DELETE` below locks rows in heap or bitmap scan order, so it can lock
 * claim B before A while an append's metadata sync locks A before B and the
 * two transactions deadlock.
 */
export async function discardPendingClaims(params: {
  sourceId: string;
  claimIds: string[];
}): Promise<void> {
  const { sourceId, claimIds } = params;
  if (claimIds.length === 0) return;
  const stillPending = and(
    inArray(schema.memoryClaims.id, claimIds),
    eq(schema.memoryClaims.status, "pending_review"),
  );
  await db.transaction(async (tx) => {
    await tx
      .select({ id: schema.sources.id })
      .from(schema.sources)
      .where(eq(schema.sources.id, sourceId))
      .for("share");
    await tx
      .select({ id: schema.memoryClaims.id })
      .from(schema.memoryClaims)
      .where(stillPending)
      .orderBy(asc(schema.memoryClaims.id))
      .for("no key update");
    await tx.delete(schema.memoryClaims).where(stillPending);
  });
}

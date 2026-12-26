import crypto from "node:crypto";
import type {
  CandidateClaim,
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
  gt,
  inArray,
  isNotNull,
  isNull,
  or,
  schema,
  sql,
} from "@whimsync/db";
import {
  bm25QueryText,
  reciprocalRankFusion,
  retrievalSignals,
} from "../cognitive/retrieval";
import { generateTextEmbeddingsBatch } from "./embeddingService";

/** Parses an LLM-provided ISO date; anything unparseable becomes null. */
export function parseOccurredAt(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Retrievable claims of the workspace: active and not past `forget_after`.
 * `status = 'active'` also matches the partial HNSW and BM25 indexes.
 */
function retrievable(workspaceId: string) {
  return and(
    eq(schema.memoryClaims.workspaceId, workspaceId),
    eq(schema.memoryClaims.status, "active"),
    or(
      isNull(schema.memoryClaims.forgetAfter),
      gt(schema.memoryClaims.forgetAfter, sql`now()`),
    ),
  );
}

const candidateColumns = {
  id: schema.memoryClaims.id,
  content: schema.memoryClaims.content,
  kind: schema.memoryClaims.kind,
  recordedAt: schema.memoryClaims.recordedAt,
};

/**
 * Nearest active claims by cosine distance. Repeats the partial HNSW
 * predicate and orders by the bare `<=>` expression so the index serves it,
 * with `hnsw.iterative_scan = 'relaxed_order'` so workspace post-filtering
 * keeps scanning past rows belonging to other tenants.
 */
export async function vectorCandidateIds(params: {
  workspaceId: string;
  queryEmbedding: number[];
  limit: number;
}): Promise<string[]> {
  const query = JSON.stringify(params.queryEmbedding);
  const rows = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT NULL::vector`);
    await tx.execute(sql`SET LOCAL hnsw.iterative_scan = 'relaxed_order'`);
    return tx
      .select({ id: schema.memoryClaims.id })
      .from(schema.memoryClaims)
      .where(
        and(
          retrievable(params.workspaceId),
          isNotNull(schema.memoryClaims.embedding),
        ),
      )
      .orderBy(sql`${schema.memoryClaims.embedding} <=> ${query}::vector`)
      .limit(params.limit);
  });
  return rows.map((r) => r.id);
}

/** Active claims ranked by ParadeDB BM25 (`|||`) over `content`. */
export async function bm25CandidateIds(params: {
  workspaceId: string;
  queryText: string;
  /** Pre-balanced BM25 term string (skips first-N truncation). */
  bm25Query?: string;
  limit: number;
}): Promise<string[]> {
  const query = params.bm25Query ?? bm25QueryText(params.queryText);
  if (!query) return [];
  const rows = await db
    .select({ id: schema.memoryClaims.id })
    .from(schema.memoryClaims)
    .where(
      and(
        retrievable(params.workspaceId),
        sql`${schema.memoryClaims.content} ||| ${query}`,
      ),
    )
    .orderBy(sql`pdb.score(${schema.memoryClaims.id}) DESC`)
    .limit(params.limit);
  return rows.map((r) => r.id);
}

/** The source's most recent active claims (same-thread earlier decisions). */
export async function recentSourceCandidateIds(params: {
  workspaceId: string;
  sourceId: string;
  limit: number;
}): Promise<string[]> {
  const rows = await db
    .select({ id: schema.memoryClaims.id })
    .from(schema.memoryClaims)
    .where(
      and(
        retrievable(params.workspaceId),
        eq(schema.memoryClaims.sourceId, params.sourceId),
      ),
    )
    .orderBy(desc(schema.memoryClaims.recordedAt))
    .limit(params.limit);
  return rows.map((r) => r.id);
}

/**
 * Candidate prior claims for one consolidation unit: vector (HNSW) and BM25
 * (ParadeDB) fused by reciprocal rank, plus (`hybrid_recent`) the source's
 * latest claims pinned when missing.
 */
export async function fetchCandidateClaims(params: {
  workspaceId: string;
  sourceId: string;
  queryText: string;
  /** Pre-balanced BM25 term string (e.g. round-robin across chunks). */
  bm25Query?: string;
  /** Query embedding for vector similarity search. */
  queryEmbedding?: number[];
  retrieval: DreamingConfig["retrieval"];
}): Promise<CandidateClaim[]> {
  const { retrieval } = params;
  if (retrieval.topK === 0) return [];
  const signals = retrievalSignals(retrieval.strategy);
  if (signals.vector && !params.queryEmbedding) {
    throw new Error(
      `Retrieval strategy '${retrieval.strategy}' needs a query embedding.`,
    );
  }

  const [vectorIds, bm25Ids, recentIds] = await Promise.all([
    signals.vector && params.queryEmbedding
      ? vectorCandidateIds({
          workspaceId: params.workspaceId,
          queryEmbedding: params.queryEmbedding,
          limit: retrieval.topK,
        })
      : [],
    signals.bm25
      ? bm25CandidateIds({
          workspaceId: params.workspaceId,
          queryText: params.queryText,
          bm25Query: params.bm25Query,
          limit: retrieval.topK,
        })
      : [],
    signals.recent && retrieval.recentK > 0
      ? recentSourceCandidateIds({
          workspaceId: params.workspaceId,
          sourceId: params.sourceId,
          limit: retrieval.recentK,
        })
      : [],
  ]);

  const ids = reciprocalRankFusion(
    [vectorIds, bm25Ids].filter((l) => l.length > 0),
    { k: retrieval.rrfK, topK: retrieval.topK, pinned: recentIds },
  );
  if (ids.length === 0) return [];

  const rows = await db
    .select(candidateColumns)
    .from(schema.memoryClaims)
    .where(
      and(
        retrievable(params.workspaceId),
        inArray(schema.memoryClaims.id, ids),
      ),
    );
  const prior = await db
    .select({ id: schema.evidence.claimId, excerpt: schema.evidence.excerpt })
    .from(schema.evidence)
    .innerJoin(schema.chunks, eq(schema.evidence.chunkId, schema.chunks.id))
    .where(
      and(
        inArray(schema.evidence.claimId, ids),
        eq(schema.chunks.workspaceId, params.workspaceId),
        isNotNull(schema.evidence.startOffset),
        isNotNull(schema.evidence.endOffset),
      ),
    )
    .orderBy(asc(schema.evidence.createdAt), asc(schema.evidence.id));
  const byId = new Map<string, CandidateClaim>(rows.map((r) => [r.id, r]));
  for (const row of prior) {
    const candidate = byId.get(row.id);
    if (candidate) {
      candidate.priorEvidence ??= [];
      candidate.priorEvidence.push(row.excerpt);
    }
  }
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

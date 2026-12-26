import {
  and,
  asc,
  type Database,
  db,
  eq,
  inArray,
  schema,
  sql,
} from "@whimsync/db";
import type { FilterDecision } from "../cognitive/noiseGate";

export type Executor =
  | Database
  | Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Stage 4 bookkeeping. `ingestion_chunks.dream_status` moves
 * pending -> queued -> filtered | consolidated (| failed), and each
 * ingestion's `dreaming_status` is derived from its slices by
 * `settleDreaming`. Indexing readiness (`ingestions.status`) is never touched.
 */

/** One claimed `ingestion_chunks` slice. */
export interface ClaimedSpan {
  id: string;
  chunkId: string;
  ingestionId: string;
  sourceType: typeof schema.ingestions.$inferSelect.sourceType;
  chunkIndex: number;
  /** Where `text` starts within `chunks.raw_text`. */
  startOffset: number;
  text: string;
  /** Already-dreamed `memory` text before the slice in the same chunk. */
  precedingText: string | null;
  /** The chunk's embedding, or null when the slice is only part of it. */
  embedding: number[] | null;
}

export interface PendingDreamStats {
  count: number;
  oldestPendingAt: Date | null;
  hasInstant: boolean;
}

/** Pending chunk stats of a source (flush thresholds, max-wait age, and mode). */
export async function getPendingDreamStats(
  workspaceId: string,
  sourceId: string,
): Promise<PendingDreamStats> {
  const [row] = await db
    .select({
      count: sql<number>`count(DISTINCT ${schema.ingestionChunks.chunkId})::int`,
      oldestPendingAt: sql<
        Date | string | null
      >`MIN(COALESCE(${schema.ingestionChunks.dreamPendingAt}, ${schema.ingestionChunks.createdAt}))`,
      hasInstant: sql<boolean>`COALESCE(BOOL_OR(${schema.ingestions.dreaming} = 'instant'), false)`,
    })
    .from(schema.ingestionChunks)
    .innerJoin(
      schema.chunks,
      eq(schema.chunks.id, schema.ingestionChunks.chunkId),
    )
    .innerJoin(
      schema.ingestions,
      eq(schema.ingestions.id, schema.ingestionChunks.ingestionId),
    )
    .where(
      and(
        eq(schema.chunks.workspaceId, workspaceId),
        eq(schema.ingestionChunks.sourceId, sourceId),
        eq(schema.ingestionChunks.dreamStatus, "pending"),
      ),
    );
  return {
    count: row?.count ?? 0,
    oldestPendingAt: row?.oldestPendingAt
      ? new Date(row.oldestPendingAt)
      : null,
    hasInstant: Boolean(row?.hasInstant),
  };
}

export async function markDreamingQueued(ingestionId: string): Promise<void> {
  await db
    .update(schema.ingestions)
    .set({
      dreamingStatus: "queued",
      errorMessage: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.ingestions.id, ingestionId),
        inArray(schema.ingestions.dreamingStatus, [
          "pending",
          "queued",
          "failed",
        ]),
      ),
    );
}

const spans = schema.ingestionChunks;

/**
 * Atomically claims every pending slice of the source (pending -> queued) and
 * returns them in ingestion order (ingestion creation, then chunk index, then
 * offset): a fast-path ingestion can take lower source-wide chunk indexes than
 * an earlier file still being parsed, so chunk index alone does not preserve
 * chronology. Slices arriving while this run consolidates stay pending for
 * the next run.
 */
export async function claimPendingSpans(
  workspaceId: string,
  sourceId: string,
): Promise<ClaimedSpan[]> {
  return db.transaction(async (tx) => {
    const claimed = await tx
      .update(spans)
      .set({ dreamStatus: "queued", updatedAt: new Date() })
      .where(
        and(
          eq(spans.sourceId, sourceId),
          eq(spans.dreamStatus, "pending"),
          sql`EXISTS (SELECT 1 FROM ${schema.chunks} WHERE ${schema.chunks.id} = ${spans.chunkId} AND ${schema.chunks.workspaceId} = ${workspaceId})`,
        ),
      )
      .returning({ id: spans.id });
    if (claimed.length === 0) return [];

    const rows = await tx
      .select({
        id: spans.id,
        chunkId: spans.chunkId,
        ingestionId: spans.ingestionId,
        sourceType: schema.ingestions.sourceType,
        chunkIndex: schema.chunks.chunkIndex,
        startOffset: spans.chunkStartOffset,
        endOffset: spans.chunkEndOffset,
        rawText: schema.chunks.rawText,
        embedding: schema.chunks.embedding,
      })
      .from(spans)
      .innerJoin(schema.chunks, eq(schema.chunks.id, spans.chunkId))
      .innerJoin(schema.ingestions, eq(schema.ingestions.id, spans.ingestionId))
      .where(
        inArray(
          spans.id,
          claimed.map((c) => c.id),
        ),
      )
      .orderBy(
        asc(schema.ingestions.createdAt),
        asc(schema.chunks.chunkIndex),
        asc(spans.chunkStartOffset),
      );

    // `only_rag` slices are never `consolidated` or `filtered`; the task type
    // check keeps them out of the context even if that changes
    const dreamed = await tx
      .select({
        chunkId: spans.chunkId,
        startOffset: spans.chunkStartOffset,
        endOffset: spans.chunkEndOffset,
      })
      .from(spans)
      .where(
        and(
          inArray(spans.chunkId, [...new Set(rows.map((r) => r.chunkId))]),
          eq(spans.taskType, "memory"),
          inArray(spans.dreamStatus, ["consolidated", "filtered"]),
        ),
      )
      .orderBy(asc(spans.chunkStartOffset));

    await tx
      .update(schema.ingestions)
      .set({ dreamingStatus: "dreaming", updatedAt: new Date() })
      .where(
        inArray(schema.ingestions.id, [
          ...new Set(rows.map((r) => r.ingestionId)),
        ]),
      );

    return rows.map(({ rawText, endOffset, embedding, ...row }) => {
      const preceding = dreamed
        .filter(
          (p) => p.chunkId === row.chunkId && p.endOffset <= row.startOffset,
        )
        .map((p) => rawText.slice(p.startOffset, p.endOffset));
      const text = rawText.slice(row.startOffset, endOffset);
      return {
        ...row,
        text,
        precedingText: preceding.length ? preceding.join("\n") : null,
        embedding: text.length === rawText.length ? embedding : null,
      };
    });
  });
}

/**
 * Records filter scores; dropped slices become `filtered`. The pipeline's
 * chunk IDs are span IDs here.
 */
export async function recordFilterDecisions(
  decisions: FilterDecision[],
): Promise<void> {
  if (decisions.length === 0) return;
  await db.transaction(async (tx) => {
    for (const d of decisions) {
      await tx
        .update(spans)
        .set({
          dreamScore: d.score,
          ...(d.kept ? {} : { dreamStatus: "filtered" as const }),
          updatedAt: new Date(),
        })
        .where(and(eq(spans.id, d.chunkId), eq(spans.dreamStatus, "queued")));
    }
  });
}

/** Marks a unit's slices consolidated; call inside the commit transaction. */
export async function markSpansConsolidated(
  executor: Executor,
  spanIds: string[],
): Promise<void> {
  if (spanIds.length === 0) return;
  await executor
    .update(spans)
    .set({ dreamStatus: "consolidated", updatedAt: new Date() })
    .where(and(inArray(spans.id, spanIds), eq(spans.dreamStatus, "queued")));
}

/**
 * Releases slices a failed run still holds: back to `pending` for a retry,
 * or `failed` on the job's final attempt.
 */
export async function releaseQueuedSpans(
  spanIds: string[],
  outcome: "pending" | "failed",
): Promise<void> {
  if (spanIds.length === 0) return;
  await db
    .update(spans)
    .set({ dreamStatus: outcome, updatedAt: new Date() })
    .where(and(inArray(spans.id, spanIds), eq(spans.dreamStatus, "queued")));
}

/**
 * Derives each ingestion's `dreaming_status` from its slices: queued ->
 * dreaming, pending -> pending, any failed -> failed, else completed.
 * Skipped (`only_rag`) ingestions are left alone.
 */
export async function settleDreaming(
  executor: Executor,
  ingestionIds: string[],
): Promise<void> {
  if (ingestionIds.length === 0) return;
  const has = (status: string) =>
    sql`EXISTS (SELECT 1 FROM ${spans} WHERE ${spans.ingestionId} = ${schema.ingestions.id} AND ${spans.dreamStatus} = ${status}::chunk_dream_status)`;
  await executor
    .update(schema.ingestions)
    .set({
      dreamingStatus: sql`CASE
        WHEN ${has("queued")} THEN 'dreaming'::dreaming_status
        WHEN ${has("pending")} THEN 'pending'::dreaming_status
        WHEN ${has("failed")} THEN 'failed'::dreaming_status
        ELSE 'completed'::dreaming_status END`,
      updatedAt: new Date(),
    })
    .where(
      and(
        inArray(schema.ingestions.id, ingestionIds),
        sql`${schema.ingestions.dreamingStatus} <> 'skipped'`,
      ),
    );
}

import type { IngestionJobScope } from "@whimsync/core";
import { asc, db, eq, lockNextChunkIndex, schema } from "@whimsync/db";
import type { ChunkItem, InsertedChunkRecord } from "./types";

/**
 * Data Access Repository for Chunking Pipeline.
 * Decouples database mutations from the BullMQ consumer lifecycle.
 */
export class ChunkerRepository {
  /**
   * Updates ingestion status to 'chunking'.
   */
  async markStatusChunking(ingestionId: string): Promise<void> {
    // Clears terminal fields left by an earlier attempt of the same job
    await db
      .update(schema.ingestions)
      .set({
        status: "chunking",
        errorMessage: null,
        completedAt: null,
        updatedAt: new Date(),
      })
      .where(eq(schema.ingestions.id, ingestionId));
  }

  /**
   * Marks ingestion as completed with 0 chunks (empty document).
   */
  async markCompletedEmpty(ingestionId: string): Promise<void> {
    const now = new Date();
    await db
      .update(schema.ingestions)
      .set({
        status: "completed",
        dreamingStatus: "skipped",
        totalChunks: 0,
        processedChunks: 0,
        failedChunks: 0,
        updatedAt: now,
        completedAt: now,
      })
      .where(eq(schema.ingestions.id, ingestionId));
  }

  /**
   * Marks ingestion as failed and records the reason.
   */
  async markFailed(ingestionId: string, errorMessage: string): Promise<void> {
    const now = new Date();
    await db
      .update(schema.ingestions)
      .set({ status: "failed", errorMessage, updatedAt: now, completedAt: now })
      .where(eq(schema.ingestions.id, ingestionId));
  }

  /**
   * Marks Stage 4 scheduling as failed after chunk indexing already succeeded,
   * preserving `status = 'completed'` so chunks remain searchable.
   */
  async markDreamingScheduleFailed(
    ingestionId: string,
    errorMessage: string,
  ): Promise<void> {
    await db
      .update(schema.ingestions)
      .set({
        dreamingStatus: "failed",
        errorMessage,
        updatedAt: new Date(),
      })
      .where(eq(schema.ingestions.id, ingestionId));
  }

  /** Status, task type and dreaming mode chosen at ingestion time. */
  async getIngestionSettings(ingestionId: string) {
    const [row] = await db
      .select({
        status: schema.ingestions.status,
        taskType: schema.ingestions.taskType,
        dreaming: schema.ingestions.dreaming,
      })
      .from(schema.ingestions)
      .where(eq(schema.ingestions.id, ingestionId))
      .limit(1);
    if (!row) throw new Error(`Ingestion not found: ${ingestionId}`);
    return row;
  }

  /** Chunks the API already inserted for this ingestion (inline fast path). */
  async loadIngestionChunks(ingestionId: string) {
    return db
      .select({ id: schema.chunks.id, rawText: schema.chunks.rawText })
      .from(schema.chunks)
      .innerJoin(
        schema.ingestionChunks,
        eq(schema.ingestionChunks.chunkId, schema.chunks.id),
      )
      .where(eq(schema.ingestionChunks.ingestionId, ingestionId))
      .orderBy(asc(schema.chunks.chunkIndex));
  }

  /**
   * Builds chunk records with monotonic, non-null offsets. A chunk without
   * offsets (a caller that skipped calculateChunkOffsets) is placed after the
   * previous chunk and flagged `offsetsApproximate`.
   */
  buildRecords(
    scope: IngestionJobScope,
    chunks: ChunkItem[],
  ): InsertedChunkRecord[] {
    let previousEnd = 0;
    return chunks.map((chunk, index) => {
      const located =
        chunk.chunkStartOffset != null && chunk.chunkEndOffset != null;
      const start = chunk.chunkStartOffset ?? previousEnd;
      const end = Math.max(
        start,
        chunk.chunkEndOffset ?? start + chunk.text.length,
      );
      previousEnd = end;
      return {
        id: crypto.randomUUID(),
        ...scope,
        rawText: chunk.text,
        chunkIndex: index,
        chunkStartOffset: start,
        chunkEndOffset: end,
        offsetsApproximate: !located || Boolean(chunk.offsetsApproximate),
        headingPath: chunk.headingPath || null,
      };
    });
  }

  /**
   * One transaction that makes the ingestion searchable:
   * 1. appends the chunk records, with their embeddings, after the source's
   *    last chunk, each with one `ingestion_chunks` slice (unless the fast
   *    path already inserted both, which only get embeddings),
   * 2. marks chunks indexed (`status = completed`) and their slices
   *    `pending` (memory) or `skipped` (only_rag),
   * 3. completes the ingestion (`status = completed`, all chunks processed)
   *    with `dreaming_status` `pending` or `skipped`, and stamps the source's
   *    `last_ingested_at`.
   *
   * Takes the source row lock first, then does nothing if the ingestion is
   * already `completed` (another job for it committed first).
   */
  async persistIndexedChunks(params: {
    scope: IngestionJobScope;
    records: { id: string; embedding: number[] }[];
    insert?: InsertedChunkRecord[];
    taskType: "memory" | "only_rag";
  }): Promise<void> {
    const { scope, records, insert, taskType } = params;
    const dream: "skipped" | "pending" =
      taskType === "only_rag" ? "skipped" : "pending";
    const now = new Date();
    const embeddings = new Map(records.map((r) => [r.id, r.embedding]));

    await db.transaction(async (tx) => {
      // The source lock comes first on every path, matching `replace`
      // (sources -> chunks -> ingestions), so the two cannot deadlock.
      const base = await lockNextChunkIndex(tx, scope.sourceId);
      // An overlapping job for the same ingestion may have committed while
      // this one was embedding; appending again would duplicate its chunks.
      const [current] = await tx
        .select({ status: schema.ingestions.status })
        .from(schema.ingestions)
        .where(eq(schema.ingestions.id, scope.ingestionId))
        .limit(1);
      if (current?.status === "completed") return;
      if (insert?.length) {
        await tx.insert(schema.chunks).values(
          insert.map(({ ingestionId: _, ...r }) => ({
            ...r,
            chunkIndex: base + r.chunkIndex,
            embedding: embeddings.get(r.id),
            status: "completed" as const,
          })),
        );
        await tx.insert(schema.ingestionChunks).values(
          insert.map((r) => ({
            sourceId: scope.sourceId,
            ingestionId: scope.ingestionId,
            chunkId: r.id,
            chunkStartOffset: 0,
            chunkEndOffset: r.rawText.length,
            taskType,
            dreamStatus: dream,
            dreamPendingAt: dream === "pending" ? now : null,
          })),
        );
      } else if (!insert) {
        for (const record of records) {
          await tx
            .update(schema.chunks)
            .set({
              embedding: record.embedding,
              status: "completed",
              updatedAt: now,
            })
            .where(eq(schema.chunks.id, record.id));
        }
        await tx
          .update(schema.ingestionChunks)
          .set({
            dreamStatus: dream,
            dreamPendingAt: dream === "pending" ? now : null,
            updatedAt: now,
          })
          .where(eq(schema.ingestionChunks.ingestionId, scope.ingestionId));
      }
      await tx
        .update(schema.ingestions)
        .set({
          status: "completed",
          totalChunks: records.length,
          processedChunks: records.length,
          failedChunks: 0,
          dreamingStatus: dream,
          errorMessage: null,
          updatedAt: now,
          completedAt: now,
        })
        .where(eq(schema.ingestions.id, scope.ingestionId));
      await tx
        .update(schema.sources)
        .set({ lastIngestedAt: now })
        .where(eq(schema.sources.id, scope.sourceId));
    });
  }
}

export const chunkerRepository = new ChunkerRepository();

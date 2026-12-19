import { extname } from "node:path";
import type { IngestionJobScope } from "@whimsync/core";
import {
  and,
  asc,
  db,
  desc,
  eq,
  inArray,
  lockNextChunkIndex,
  ne,
  notInArray,
  schema,
  sql,
} from "@whimsync/db";
import { isCoalescable } from "./appendPlan";
import type {
  AppendContext,
  ChunkItem,
  InsertedChunkRecord,
  ReusableChunk,
  SourceContent,
  TailChunk,
  TailUpdate,
} from "./types";

const tailColumns = {
  id: schema.chunks.id,
  rawText: schema.chunks.rawText,
  headingPath: schema.chunks.headingPath,
  status: schema.chunks.status,
  chunkEndOffset: schema.chunks.chunkEndOffset,
  offsetsApproximate: schema.chunks.offsetsApproximate,
};

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Makes the matching `only_rag` slices `pending`, with their ingestions. */
async function upgradeSlices(
  tx: Transaction,
  where: ReturnType<typeof eq>,
): Promise<void> {
  const now = new Date();
  const upgraded = await tx
    .update(schema.ingestionChunks)
    .set({
      taskType: "memory",
      dreamStatus: "pending",
      dreamPendingAt: now,
      updatedAt: now,
    })
    .where(
      and(
        where,
        eq(schema.ingestionChunks.taskType, "only_rag"),
        eq(schema.ingestionChunks.dreamStatus, "skipped"),
      ),
    )
    .returning({ ingestionId: schema.ingestionChunks.ingestionId });
  if (upgraded.length) {
    await tx
      .update(schema.ingestions)
      .set({ dreamingStatus: "pending", updatedAt: now })
      .where(
        inArray(schema.ingestions.id, [
          ...new Set(upgraded.map((u) => u.ingestionId)),
        ]),
      );
  }
}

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
        operation: schema.ingestions.operation,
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
   * What an append is planned against: the source's content hash, the text of
   * every ingestion that contributed chunks (inline text or a storage key),
   * and its last chunk.
   */
  async getAppendContext(sourceId: string): Promise<AppendContext> {
    const [source] = await db
      .select({
        contentHash: schema.sources.contentHash,
        contentLength: schema.sources.contentLength,
      })
      .from(schema.sources)
      .where(eq(schema.sources.id, sourceId));
    const [tail] = await db
      .select(tailColumns)
      .from(schema.chunks)
      .where(eq(schema.chunks.sourceId, sourceId))
      .orderBy(desc(schema.chunks.chunkIndex))
      .limit(1);
    const tailOrigins = tail
      ? await db
          .select({
            fileName: schema.ingestions.fileName,
            sourceType: schema.ingestions.sourceType,
          })
          .from(schema.ingestionChunks)
          .innerJoin(
            schema.ingestions,
            eq(schema.ingestions.id, schema.ingestionChunks.ingestionId),
          )
          .where(eq(schema.ingestionChunks.chunkId, tail.id))
      : [];
    const contributions = await db
      .select({
        rawText: schema.ingestions.rawText,
        markdownStorageKey: schema.ingestions.markdownStorageKey,
        rawStorageKey: schema.ingestions.rawStorageKey,
      })
      .from(schema.ingestions)
      .where(
        and(
          eq(schema.ingestions.sourceId, sourceId),
          sql`EXISTS (SELECT 1 FROM ${schema.ingestionChunks} WHERE ${schema.ingestionChunks.ingestionId} = ${schema.ingestions.id})`,
          eq(schema.ingestions.status, "completed"),
        ),
      )
      .orderBy(asc(schema.ingestions.completedAt));
    return {
      contentHash: source?.contentHash ?? null,
      contentLength: source?.contentLength ?? null,
      tail: tail
        ? {
            ...tail,
            // Binary documents are parsed to Markdown
            coalescable: tailOrigins.every(
              (o) =>
                o.sourceType !== "text_file" ||
                isCoalescable(extname(o.fileName ?? "")),
            ),
          }
        : null,
      contributions: contributions.map((c) => ({
        rawText: c.rawText,
        storageKey: c.markdownStorageKey ?? c.rawStorageKey,
      })),
    };
  }

  /**
   * Whether an ingestion received before this one is still being processed.
   * One untouched for an hour is taken to be lost and is not waited for; this
   * one is touched so that later ones keep waiting for it.
   */
  async hasEarlierInFlight(
    sourceId: string,
    ingestionId: string,
  ): Promise<boolean> {
    const { ingestions } = schema;
    const [earlier] = await db
      .select({ id: ingestions.id })
      .from(ingestions)
      .where(
        and(
          eq(ingestions.sourceId, sourceId),
          notInArray(ingestions.status, ["completed", "failed"]),
          sql`${ingestions.updatedAt} > now() - interval '1 hour'`,
          sql`(${ingestions.createdAt}, ${ingestions.id}) < (SELECT created_at, id FROM ${ingestions} WHERE id = ${ingestionId})`,
        ),
      )
      .limit(1);
    if (!earlier) return false;
    await db
      .update(ingestions)
      .set({ updatedAt: new Date() })
      .where(eq(ingestions.id, ingestionId));
    return true;
  }

  /**
   * Completes an append whose content the source already holds: no chunks are
   * written. For a `memory` append, the source's `only_rag` slices are upgraded
   * to `pending`. Returns false when the source changed since it was read.
   */
  async completeDuplicate(params: {
    scope: IngestionJobScope;
    contentLength: number;
  }): Promise<boolean> {
    const { scope, contentLength } = params;
    const now = new Date();
    return db.transaction(async (tx) => {
      await lockNextChunkIndex(tx, scope.sourceId);
      const [source] = await tx
        .select({ contentLength: schema.sources.contentLength })
        .from(schema.sources)
        .where(eq(schema.sources.id, scope.sourceId));
      // A null length was computed by the caller from the ingestions
      if (
        source?.contentLength !== null &&
        source?.contentLength !== contentLength
      ) {
        return false;
      }

      // Read under lock: a re-upload may have switched it to `memory`
      const [current] = await tx
        .select({ taskType: schema.ingestions.taskType })
        .from(schema.ingestions)
        .where(eq(schema.ingestions.id, scope.ingestionId))
        .for("no key update");
      if (current?.taskType === "memory") {
        await upgradeSlices(
          tx,
          eq(schema.ingestionChunks.sourceId, scope.sourceId),
        );
      }
      await tx
        .update(schema.ingestions)
        .set({
          status: "completed",
          dreamingStatus: "skipped",
          totalChunks: 0,
          processedChunks: 0,
          failedChunks: 0,
          errorMessage: null,
          updatedAt: now,
          completedAt: now,
        })
        .where(eq(schema.ingestions.id, scope.ingestionId));
      return true;
    });
  }

  /**
   * The chunks of an ingestion of identical bytes, or null unless it still owns
   * all of them alone: a chunk shared with an append holds other text too.
   */
  async loadReusableChunks(
    ingestionId: string,
    workspaceId: string,
  ): Promise<ReusableChunk[] | null> {
    const own = schema.ingestionChunks;
    const rows = await db
      .select({
        text: schema.chunks.rawText,
        headingPath: schema.chunks.headingPath,
        chunkStartOffset: schema.chunks.chunkStartOffset,
        chunkEndOffset: schema.chunks.chunkEndOffset,
        offsetsApproximate: schema.chunks.offsetsApproximate,
        embedding: schema.chunks.embedding,
        sliceStart: own.chunkStartOffset,
        sliceEnd: own.chunkEndOffset,
        slices: sql<number>`(SELECT count(*)::int FROM ${own} AS s WHERE s.chunk_id = ${schema.chunks.id})`,
        total: schema.ingestions.totalChunks,
      })
      .from(own)
      .innerJoin(schema.chunks, eq(schema.chunks.id, own.chunkId))
      .innerJoin(schema.ingestions, eq(schema.ingestions.id, own.ingestionId))
      .where(
        and(
          eq(own.ingestionId, ingestionId),
          eq(schema.chunks.workspaceId, workspaceId),
          eq(schema.ingestions.status, "completed"),
        ),
      )
      .orderBy(asc(schema.chunks.chunkIndex));
    const whole =
      rows.length > 0 &&
      rows.length === rows[0]?.total &&
      rows.every(
        (r) =>
          r.slices === 1 &&
          r.sliceStart === 0 &&
          r.sliceEnd === r.text.length &&
          r.embedding,
      );
    if (!whole) return null;
    return rows.map(({ sliceStart, sliceEnd, slices, total, ...chunk }) => ({
      ...chunk,
      embedding: chunk.embedding as number[],
    }));
  }

  /**
   * Switches an indexed `only_rag` ingestion's slices to `pending`. An append
   * with no slices was a repeat, so the source's content is upgraded instead.
   * Safe to repeat.
   */
  async upgradeIngestion(ingestionId: string): Promise<void> {
    await db.transaction(async (tx) => {
      const [ingestion] = await tx
        .select({
          sourceId: schema.ingestions.sourceId,
          operation: schema.ingestions.operation,
          totalChunks: schema.ingestions.totalChunks,
        })
        .from(schema.ingestions)
        .where(eq(schema.ingestions.id, ingestionId));
      if (!ingestion) return;
      const repeat =
        ingestion.operation === "append" && ingestion.totalChunks === 0;
      await upgradeSlices(
        tx,
        repeat
          ? eq(schema.ingestionChunks.sourceId, ingestion.sourceId)
          : eq(schema.ingestionChunks.ingestionId, ingestionId),
      );
    });
  }

  /** Undoes a switch to `memory` that never happened, so it can be retried. */
  async revertUpgrade(
    ingestionId: string,
    errorMessage: string,
  ): Promise<void> {
    await db
      .update(schema.ingestions)
      .set({ taskType: "only_rag", errorMessage, updatedAt: new Date() })
      .where(eq(schema.ingestions.id, ingestionId));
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
   * With `tail`, the source's last chunk also grows and gains a slice.
   * 3. completes the ingestion (`status = completed`, all chunks processed)
   *    with `dreaming_status` `pending` or `skipped`, and stamps the source's
   *    `last_ingested_at`.
   */
  async persistIndexedChunks(params: {
    scope: IngestionJobScope;
    records: { id: string; embedding: number[] }[];
    insert?: InsertedChunkRecord[];
    content?: SourceContent;
    tail?: TailUpdate;
    // The source state the append was planned against
    expected?: {
      contentLength: number | null;
      tail: Omit<TailChunk, "coalescable"> | null;
    };
  }): Promise<boolean> {
    const { scope, records, insert, tail, expected } = params;
    const now = new Date();
    const embeddings = new Map(records.map((r) => [r.id, r.embedding]));

    return db.transaction(async (tx) => {
      const base = await lockNextChunkIndex(tx, scope.sourceId);
      if (expected) {
        const [source] = await tx
          .select({ contentLength: schema.sources.contentLength })
          .from(schema.sources)
          .where(eq(schema.sources.id, scope.sourceId));
        const [last] = await tx
          .select(tailColumns)
          .from(schema.chunks)
          .where(eq(schema.chunks.sourceId, scope.sourceId))
          .orderBy(desc(schema.chunks.chunkIndex))
          .limit(1);
        if (
          source?.contentLength !== expected.contentLength ||
          last?.id !== expected.tail?.id ||
          last?.rawText !== expected.tail?.rawText ||
          last?.status !== expected.tail?.status
        ) {
          return false;
        }
      }
      // Read under lock: a re-upload may have switched it to `memory`
      const [current] = await tx
        .select({ taskType: schema.ingestions.taskType })
        .from(schema.ingestions)
        .where(eq(schema.ingestions.id, scope.ingestionId))
        .for("no key update");
      const taskType = current?.taskType ?? "memory";
      const dream: "skipped" | "pending" =
        taskType === "only_rag" ? "skipped" : "pending";
      const slices = (insert ?? []).map((r) => ({
        chunkId: r.id,
        start: 0,
        end: r.rawText.length,
      }));
      if (tail) {
        await tx
          .update(schema.chunks)
          .set({
            rawText: tail.rawText,
            chunkEndOffset: tail.chunkEndOffset,
            offsetsApproximate: tail.offsetsApproximate,
            embedding: tail.embedding,
            updatedAt: now,
          })
          .where(eq(schema.chunks.id, tail.id));
        slices.unshift({
          chunkId: tail.id,
          start: tail.sliceStart,
          end: tail.rawText.length,
        });
      }
      if (insert?.length) {
        await tx.insert(schema.chunks).values(
          insert.map(({ ingestionId: _, ...r }) => ({
            ...r,
            chunkIndex: base + r.chunkIndex,
            embedding: embeddings.get(r.id),
            status: "completed" as const,
          })),
        );
      }
      if (insert && slices.length) {
        await tx.insert(schema.ingestionChunks).values(
          slices.map((slice) => ({
            sourceId: scope.sourceId,
            ingestionId: scope.ingestionId,
            chunkId: slice.chunkId,
            chunkStartOffset: slice.start,
            chunkEndOffset: slice.end,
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
            taskType,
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
          totalChunks: insert ? slices.length : records.length,
          processedChunks: insert ? slices.length : records.length,
          failedChunks: 0,
          dreamingStatus: dream,
          errorMessage: null,
          updatedAt: now,
          completedAt: now,
        })
        .where(eq(schema.ingestions.id, scope.ingestionId));
      let { content } = params;
      if (content && !expected) {
        // Not an append: if the source holds other ingestions after all, this
        // text alone does not describe it
        const [other] = await tx
          .select({ id: schema.ingestionChunks.id })
          .from(schema.ingestionChunks)
          .where(
            and(
              eq(schema.ingestionChunks.sourceId, scope.sourceId),
              ne(schema.ingestionChunks.ingestionId, scope.ingestionId),
            ),
          )
          .limit(1);
        if (other) content = { length: null, hash: null };
      }
      await tx
        .update(schema.sources)
        .set({
          lastIngestedAt: now,
          ...(content
            ? { contentHash: content.hash, contentLength: content.length }
            : {}),
        })
        .where(eq(schema.sources.id, scope.sourceId));
      return true;
    });
  }
}

export const chunkerRepository = new ChunkerRepository();

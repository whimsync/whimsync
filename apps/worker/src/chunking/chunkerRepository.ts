import { extname } from "node:path";
import type { IngestionJobScope } from "@whimsync/core";
import {
  and,
  asc,
  db,
  desc,
  eq,
  inArray,
  isNull,
  lockNextChunkIndex,
  ne,
  notInArray,
  schema,
  sql,
} from "@whimsync/db";
import { isCoalescable } from "./appendPlan";
import { deriveSourceTitle } from "./sourceTitle";
import type {
  AppendContext,
  ChunkItem,
  Contribution,
  ExpectedSource,
  InsertedChunkRecord,
  ReusableChunk,
  SourceContent,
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

/**
 * Whether the source still matches what an append was planned against: the
 * same cached content length and the same last chunk. Call under the source
 * lock.
 */
async function sourceMatches(
  tx: Transaction,
  sourceId: string,
  expected: ExpectedSource,
): Promise<boolean> {
  const [source] = await tx
    .select({ contentLength: schema.sources.contentLength })
    .from(schema.sources)
    .where(eq(schema.sources.id, sourceId));
  const [last] = await tx
    .select(tailColumns)
    .from(schema.chunks)
    .where(eq(schema.chunks.sourceId, sourceId))
    .orderBy(desc(schema.chunks.chunkIndex))
    .limit(1);
  return (
    source?.contentLength === expected.contentLength &&
    last?.id === expected.tail?.id &&
    last?.rawText === expected.tail?.rawText &&
    last?.status === expected.tail?.status
  );
}

/** Title for a source that has none, from its first chunk; else undefined. */
async function missingTitle(
  tx: Transaction,
  sourceId: string,
): Promise<string | undefined> {
  const [first] = await tx
    .select({ rawText: schema.chunks.rawText })
    .from(schema.chunks)
    .innerJoin(schema.sources, eq(schema.sources.id, schema.chunks.sourceId))
    .where(
      and(
        eq(schema.chunks.sourceId, sourceId),
        eq(schema.chunks.chunkIndex, 0),
        isNull(schema.sources.title),
      ),
    );
  return (first && deriveSourceTitle(first.rawText)) ?? undefined;
}

/** Ingestions of the source whose content counts as its content. */
const indexedIngestion = (sourceId: string) =>
  and(
    eq(schema.ingestions.sourceId, sourceId),
    eq(schema.ingestions.status, "completed"),
  );

/**
 * Indexed ingestions that contributed chunks: together, the source's content.
 * A repeat contributes none, so it is never counted twice.
 */
const contributing = (sourceId: string) =>
  and(
    indexedIngestion(sourceId),
    sql`EXISTS (SELECT 1 FROM ${schema.ingestionChunks} WHERE ${schema.ingestionChunks.ingestionId} = ${schema.ingestions.id})`,
  );

/**
 * The slices an upgrade of this ingestion to `memory` covers: its own, or for
 * a repeat, those of the ingestions it matched. Null when it covers none.
 */
async function upgradeTarget(
  tx: Transaction,
  ingestionId: string,
): Promise<Parameters<typeof and>[number] | null> {
  const [ingestion] = await tx
    .select({
      sourceId: schema.ingestions.sourceId,
      repeated: schema.ingestions.repeatedIngestionIds,
    })
    .from(schema.ingestions)
    .where(eq(schema.ingestions.id, ingestionId));
  if (!ingestion) return null;
  if (ingestion.repeated === null) {
    return eq(schema.ingestionChunks.ingestionId, ingestionId);
  }
  if (ingestion.repeated.length === 0) return null;
  return and(
    eq(schema.ingestionChunks.sourceId, ingestion.sourceId),
    inArray(schema.ingestionChunks.ingestionId, ingestion.repeated),
  );
}

/** Makes the matching `only_rag` slices `pending`, with their ingestions. */
async function upgradeSlices(
  tx: Transaction,
  where: Parameters<typeof and>[number],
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

  /**
   * Status, task type and dreaming mode chosen at ingestion time. Null once the
   * ingestion was deleted, with its source or by a `replace`.
   */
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
    return row ?? null;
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
   * What an append is planned against: the source's cached content length and
   * hash, and its last chunk.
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
    };
  }

  /**
   * The text of every indexed ingestion that contributed chunks to the source,
   * in the order they completed (inline text or a storage key). Only read when
   * the cached length or hash cannot settle whether an append is a repeat.
   */
  async getContributions(sourceId: string): Promise<Contribution[]> {
    const rows = await db
      .select({
        rawText: schema.ingestions.rawText,
        markdownStorageKey: schema.ingestions.markdownStorageKey,
        rawStorageKey: schema.ingestions.rawStorageKey,
      })
      .from(schema.ingestions)
      .where(contributing(sourceId))
      // The id breaks ties, so equal timestamps cannot change the hash
      .orderBy(asc(schema.ingestions.completedAt), asc(schema.ingestions.id));
    return rows.map((c) => ({
      rawText: c.rawText,
      storageKey: c.markdownStorageKey ?? c.rawStorageKey,
    }));
  }

  /**
   * Whether an ingestion received before this one is still being processed.
   * One untouched for an hour is taken to be lost and is not waited for; this
   * one is touched (at most once a minute) so that later ones keep waiting for
   * it.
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
      .where(
        and(
          eq(ingestions.id, ingestionId),
          sql`${ingestions.updatedAt} < now() - interval '1 minute'`,
        ),
      );
    return true;
  }

  /**
   * Completes an append whose content the source already holds: no chunks are
   * written. For a `memory` append, the `only_rag` slices of the source's
   * indexed ingestions (the content it repeats) are upgraded to `pending`.
   * `content` (the recomputed length and hash) is cached on the source.
   *
   * Returns `stale` when the source changed since `expected` was read, and
   * `missing` when the ingestion is gone (a `replace` deleted it), in which
   * case nothing is upgraded.
   */
  async completeDuplicate(params: {
    scope: IngestionJobScope;
    expected: ExpectedSource;
    content: SourceContent;
  }): Promise<"completed" | "stale" | "missing"> {
    const { scope, expected, content } = params;
    const now = new Date();
    return db.transaction(async (tx) => {
      await lockNextChunkIndex(tx, scope.sourceId);
      // Read under lock: a re-upload may have switched it to `memory`
      const [current] = await tx
        .select({
          status: schema.ingestions.status,
          taskType: schema.ingestions.taskType,
        })
        .from(schema.ingestions)
        .where(eq(schema.ingestions.id, scope.ingestionId))
        .for("no key update");
      if (!current) return "missing";
      if (current.status === "completed") return "completed";
      if (!(await sourceMatches(tx, scope.sourceId, expected))) return "stale";

      // The content this repeat matched, recorded so that re-uploading it as
      // `memory` later upgrades exactly that. A failed or unfinished
      // ingestion's slices are not part of it.
      const repeated = (
        await tx
          .select({ id: schema.ingestions.id })
          .from(schema.ingestions)
          .where(contributing(scope.sourceId))
      ).map((r) => r.id);
      if (current.taskType === "memory" && repeated.length) {
        await upgradeSlices(
          tx,
          and(
            eq(schema.ingestionChunks.sourceId, scope.sourceId),
            inArray(schema.ingestionChunks.ingestionId, repeated),
          ),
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
          repeatedIngestionIds: repeated,
          errorMessage: null,
          updatedAt: now,
          completedAt: now,
        })
        .where(eq(schema.ingestions.id, scope.ingestionId));
      // The content is unchanged, so later appends need not read it back
      await tx
        .update(schema.sources)
        .set({ contentLength: content.length, contentHash: content.hash })
        .where(eq(schema.sources.id, scope.sourceId));
      return "completed";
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
   * Switches an indexed `only_rag` ingestion's slices to `pending`. A repeat
   * has none of its own, so the content it matched is upgraded instead; an
   * empty append upgrades nothing. Safe to repeat.
   */
  async upgradeIngestion(ingestionId: string): Promise<void> {
    await db.transaction(async (tx) => {
      const target = await upgradeTarget(tx, ingestionId);
      if (target) await upgradeSlices(tx, target);
    });
  }

  /**
   * Undoes a switch to `memory` whose upgrade never ran, so a re-upload can
   * redo it. If its slices were upgraded after all (the commit outlived the
   * connection, or another upload upgraded them), the task type stays
   * `memory` and dreaming is marked `failed`, which a re-upload retries.
   */
  async revertUpgrade(
    ingestionId: string,
    errorMessage: string,
  ): Promise<void> {
    await db.transaction(async (tx) => {
      const target = await upgradeTarget(tx, ingestionId);
      const [upgraded] = target
        ? await tx
            .select({ id: schema.ingestionChunks.id })
            .from(schema.ingestionChunks)
            .where(and(target, eq(schema.ingestionChunks.taskType, "memory")))
            .limit(1)
        : [];
      await tx
        .update(schema.ingestions)
        .set({
          ...(upgraded
            ? { dreamingStatus: "failed" as const }
            : { taskType: "only_rag" as const }),
          errorMessage,
          updatedAt: new Date(),
        })
        .where(eq(schema.ingestions.id, ingestionId));
    });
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
   *    `last_ingested_at`, and a title from its first chunk if it has none.
   *
   * Takes the source row lock first, then does nothing if the ingestion is
   * already `completed` (another job for it committed first) and returns
   * `true`. Returns `false` if the source changed since `expected`.
   */
  async persistIndexedChunks(params: {
    scope: IngestionJobScope;
    records: { id: string; embedding: number[] }[];
    insert?: InsertedChunkRecord[];
    content?: SourceContent;
    tail?: TailUpdate;
    // The source state the append was planned against
    expected?: ExpectedSource;
  }): Promise<boolean> {
    const { scope, records, insert, tail, expected } = params;
    const now = new Date();
    const embeddings = new Map(records.map((r) => [r.id, r.embedding]));

    return db.transaction(async (tx) => {
      // The source lock comes first on every path, matching `replace`
      // (sources -> chunks -> ingestions), so the two cannot deadlock.
      const base = await lockNextChunkIndex(tx, scope.sourceId);
      // An overlapping job for the same ingestion may have committed while
      // this one was embedding; appending again would duplicate its chunks.
      // Nothing is left to persist, so report success. The task type is read
      // under the same lock: a re-upload may have switched it to `memory`.
      const [current] = await tx
        .select({
          status: schema.ingestions.status,
          taskType: schema.ingestions.taskType,
        })
        .from(schema.ingestions)
        .where(eq(schema.ingestions.id, scope.ingestionId))
        .for("no key update");
      if (current?.status === "completed") return true;
      if (expected && !(await sourceMatches(tx, scope.sourceId, expected))) {
        return false;
      }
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
          title: await missingTitle(tx, scope.sourceId),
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

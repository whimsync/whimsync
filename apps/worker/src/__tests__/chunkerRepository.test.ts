import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  asc,
  db,
  eq,
  getTableColumns,
  lockNextChunkIndex,
  schema,
} from "@whimsync/db";
import { chunkerRepository } from "../chunking/chunkerRepository";
import type { ChunkItem } from "../chunking/types";
import { claimPendingSpans } from "../services/dreamProgress";
import {
  cleanupWorkerScopes,
  getIngestion,
  seedWorkerScope,
  type WorkerTestScope,
} from "./testUtils";

let scope: WorkerTestScope;

async function seedQueuedIngestion(createdAt?: Date): Promise<string> {
  const [ingestion] = await db
    .insert(schema.ingestions)
    .values({
      orgId: scope.orgId,
      workspaceId: scope.workspaceId,
      sourceId: scope.sourceId,
      sourceType: "inline_text",
      rawText: "placeholder",
      ...(createdAt ? { createdAt } : {}),
    })
    .returning({ id: schema.ingestions.id });
  return ingestion.id;
}

/** The ingestion's chunk rows in chunk order. */
function ingestionChunks(ingestionId: string) {
  return db
    .select({
      ...getTableColumns(schema.chunks),
      dreamStatus: schema.ingestionChunks.dreamStatus,
    })
    .from(schema.chunks)
    .innerJoin(
      schema.ingestionChunks,
      eq(schema.ingestionChunks.chunkId, schema.chunks.id),
    )
    .where(eq(schema.ingestionChunks.ingestionId, ingestionId))
    .orderBy(asc(schema.chunks.chunkIndex));
}

/** Builds records for `chunks` and indexes them as the chunker does. */
async function indexChunks(
  ingestionId: string,
  chunks: ChunkItem[],
  taskType: "memory" | "only_rag" = "memory",
) {
  const chunkScope = { ...scope, ingestionId };
  const records = chunkerRepository.buildRecords(chunkScope, chunks);
  await chunkerRepository.persistIndexedChunks({
    scope: chunkScope,
    insert: records,
    records: records.map((r) => ({
      id: r.id,
      embedding: Array(768).fill(0.2),
    })),
    taskType,
  });
}

describe("Chunker Repository (`chunkerRepository`)", () => {
  beforeAll(async () => {
    await cleanupWorkerScopes();
    scope = await seedWorkerScope();
  });

  afterAll(async () => {
    await cleanupWorkerScopes([scope]);
  });

  test("persists embedded chunks with monotonic offsets and completes the ingestion (memory)", async () => {
    const ingestionId = await seedQueuedIngestion();
    await indexChunks(ingestionId, [
      { text: "First chunk.", chunkStartOffset: 0, chunkEndOffset: 12 },
      // Unlocated chunk: placed directly after the previous one
      { text: "Rewritten.", chunkStartOffset: null, chunkEndOffset: null },
      { text: "Third.", chunkStartOffset: 30, chunkEndOffset: 36 },
    ]);

    const rows = await ingestionChunks(ingestionId);
    expect(rows.map((r) => [r.chunkStartOffset, r.chunkEndOffset])).toEqual([
      [0, 12],
      [12, 22],
      [30, 36],
    ]);
    expect(rows.map((r) => r.offsetsApproximate)).toEqual([false, true, false]);
    expect(rows.every((r) => r.sourceId === scope.sourceId)).toBe(true);
    expect(rows.every((r) => r.embedding?.length === 768)).toBe(true);
    expect(
      rows.every(
        (r) => r.status === "completed" && r.dreamStatus === "pending",
      ),
    ).toBe(true);

    const ingestion = await getIngestion(ingestionId);
    expect(ingestion.status).toBe("completed");
    expect(ingestion.dreamingStatus).toBe("pending");
    expect(ingestion.totalChunks).toBe(3);
    expect(ingestion.processedChunks).toBe(3);

    const [source] = await db
      .select()
      .from(schema.sources)
      .where(eq(schema.sources.id, scope.sourceId));
    expect(source.lastIngestedAt).not.toBeNull();
  });

  test("chunk_index continues across ingestions of one source", async () => {
    const first = await seedQueuedIngestion();
    await indexChunks(first, [{ text: "One." }, { text: "Two." }]);
    const second = await seedQueuedIngestion();
    await indexChunks(second, [{ text: "Three." }]);

    const [, last] = await ingestionChunks(first);
    const [next] = await ingestionChunks(second);
    expect(next.chunkIndex).toBe(last.chunkIndex + 1);
  });

  test("a second job for an already completed ingestion appends nothing", async () => {
    const ingestionId = await seedQueuedIngestion();
    await indexChunks(ingestionId, [{ text: "Once." }, { text: "Twice?" }]);
    // An overlapping job that passed the handler's check before the first
    // committed persists its own batch afterwards
    await indexChunks(ingestionId, [{ text: "Once." }, { text: "Twice?" }]);

    expect(await ingestionChunks(ingestionId)).toHaveLength(2);
    const ingestion = await getIngestion(ingestionId);
    expect(ingestion.totalChunks).toBe(2);
  });

  test("claims pending chunks in ingestion order, not chunk index order", async () => {
    // Drain what earlier tests left pending in this source
    await claimPendingSpans(scope.workspaceId, scope.sourceId);

    const earlier = await seedQueuedIngestion(new Date(Date.now() - 60_000));
    const later = await seedQueuedIngestion(new Date());
    // The later ingestion finishes indexing first, so it takes lower indexes
    await indexChunks(later, [{ text: "Later update." }]);
    await indexChunks(earlier, [{ text: "Earlier text." }]);

    const claimed = await claimPendingSpans(scope.workspaceId, scope.sourceId);
    expect(claimed.map((c) => c.ingestionId)).toEqual([earlier, later]);
    expect(claimed[0].chunkIndex).toBeGreaterThan(claimed[1].chunkIndex);
  });

  test("only_rag ingestions skip dreaming", async () => {
    const ingestionId = await seedQueuedIngestion();
    await indexChunks(
      ingestionId,
      [{ text: "Only indexed.", chunkStartOffset: 0, chunkEndOffset: 13 }],
      "only_rag",
    );

    const [row] = await ingestionChunks(ingestionId);
    expect(row.dreamStatus).toBe("skipped");
    const ingestion = await getIngestion(ingestionId);
    expect(ingestion.status).toBe("completed");
    expect(ingestion.dreamingStatus).toBe("skipped");
  });

  test("pre-chunked ingestions embed the API's chunk rows in place", async () => {
    const ingestionId = await seedQueuedIngestion();
    const chunkScope = { ...scope, ingestionId };
    // Inserted out of order: loading must follow chunk_index
    const base = await db.transaction((tx) =>
      lockNextChunkIndex(tx, scope.sourceId),
    );
    for (const [offset, text] of [
      [1, "Second note."],
      [0, "First note."],
    ] as const) {
      const [chunk] = await db
        .insert(schema.chunks)
        .values({
          orgId: scope.orgId,
          workspaceId: scope.workspaceId,
          sourceId: scope.sourceId,
          chunkIndex: base + offset,
          chunkStartOffset: 0,
          chunkEndOffset: text.length,
          rawText: text,
        })
        .returning({ id: schema.chunks.id });
      await db.insert(schema.ingestionChunks).values({
        sourceId: scope.sourceId,
        ingestionId,
        chunkId: chunk.id,
        chunkStartOffset: 0,
        chunkEndOffset: text.length,
        taskType: "memory",
        dreamStatus: "skipped",
      });
    }

    const existing = await chunkerRepository.loadIngestionChunks(ingestionId);
    expect(existing.map((c) => c.rawText)).toEqual([
      "First note.",
      "Second note.",
    ]);

    await chunkerRepository.persistIndexedChunks({
      scope: chunkScope,
      records: existing.map((c) => ({
        id: c.id,
        embedding: Array(768).fill(0.3),
      })),
      taskType: "memory",
    });

    const rows = await ingestionChunks(ingestionId);
    expect(rows.map((r) => r.id)).toEqual(existing.map((c) => c.id));
    for (const row of rows) {
      expect(row.embedding?.length).toBe(768);
      expect(row.status).toBe("completed");
      expect(row.dreamStatus).toBe("pending");
    }
    const ingestion = await getIngestion(ingestionId);
    expect(ingestion.status).toBe("completed");
    expect(ingestion.dreamingStatus).toBe("pending");
    expect(ingestion.totalChunks).toBe(2);
  });

  test("an empty document completes with no chunks and skips dreaming", async () => {
    const ingestionId = await seedQueuedIngestion();

    await chunkerRepository.markCompletedEmpty(ingestionId);

    const ingestion = await getIngestion(ingestionId);
    expect(ingestion.status).toBe("completed");
    expect(ingestion.dreamingStatus).toBe("skipped");
    expect(ingestion.totalChunks).toBe(0);
    expect(ingestion.processedChunks).toBe(0);
    expect(ingestion.completedAt).not.toBeNull();
    expect(await ingestionChunks(ingestionId)).toEqual([]);
  });

  test("a dreaming schedule failure keeps the indexed ingestion searchable", async () => {
    const ingestionId = await seedQueuedIngestion();
    await indexChunks(ingestionId, [
      { text: "Indexed.", chunkStartOffset: 0, chunkEndOffset: 8 },
    ]);

    await chunkerRepository.markDreamingScheduleFailed(
      ingestionId,
      "queue unavailable",
    );

    const ingestion = await getIngestion(ingestionId);
    expect(ingestion.status).toBe("completed");
    expect(ingestion.dreamingStatus).toBe("failed");
    expect(ingestion.errorMessage).toBe("queue unavailable");
    expect((await ingestionChunks(ingestionId))[0]?.status).toBe("completed");
  });

  test("records the failure reason and completion time when chunking fails", async () => {
    const ingestionId = await seedQueuedIngestion();

    await chunkerRepository.markFailed(ingestionId, "storage unavailable");

    const ingestion = await getIngestion(ingestionId);
    expect(ingestion.status).toBe("failed");
    expect(ingestion.errorMessage).toBe("storage unavailable");
    expect(ingestion.completedAt).not.toBeNull();
  });

  test("a retry clears the failure left by an earlier attempt", async () => {
    const ingestionId = await seedQueuedIngestion();
    await chunkerRepository.markFailed(ingestionId, "transient");

    await chunkerRepository.markStatusChunking(ingestionId);

    const ingestion = await getIngestion(ingestionId);
    expect(ingestion.status).toBe("chunking");
    expect(ingestion.errorMessage).toBeNull();
    expect(ingestion.completedAt).toBeNull();
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { asc, db, eq, schema } from "@whimsync/db";
import { chunkerEngine, chunkerRepository } from "../chunking";
import { CHUNK_SIZE } from "../chunking/types";
import { handleChunkingJob } from "../services/chunkingHandler";
import {
  cleanupWorkerScopes,
  getIngestion,
  seedWorkerScope,
  type WorkerTestScope,
} from "./testUtils";

let scope: WorkerTestScope;
let embedded: string[] = [];
let scheduled = 0;

/** Runs the chunking job of a new inline ingestion of the scope's source. */
async function ingest(
  text: string,
  operation: "create" | "append" = "append",
  taskType: "memory" | "only_rag" = "memory",
): Promise<string> {
  const [ingestion] = await db
    .insert(schema.ingestions)
    .values({
      orgId: scope.orgId,
      workspaceId: scope.workspaceId,
      sourceId: scope.sourceId,
      sourceType: "inline_text",
      rawText: text,
      operation,
      taskType,
    })
    .returning({ id: schema.ingestions.id });
  await handleChunkingJob(
    {
      id: ingestion.id,
      data: {
        orgId: scope.orgId,
        workspaceId: scope.workspaceId,
        sourceId: scope.sourceId,
        ingestionId: ingestion.id,
        sourceType: "inline_text",
        rawTextInline: text,
        fileExtension: ".txt",
      },
      attemptsMade: 0,
      opts: {},
    },
    {
      repo: chunkerRepository,
      getObjectAsString: async () => "",
      split: (source, options) => chunkerEngine.process(source, options),
      embedBatch: async (texts) => {
        embedded.push(...texts);
        return texts.map(() => Array(768).fill(0.1));
      },
      schedule: async () => {
        scheduled++;
        return { delayMs: 0, scheduled: true };
      },
      queue: {} as never,
      scheduleConfig: {} as never,
    },
  );
  return ingestion.id;
}

const chunkRows = () =>
  db
    .select()
    .from(schema.chunks)
    .where(eq(schema.chunks.sourceId, scope.sourceId))
    .orderBy(asc(schema.chunks.chunkIndex));

const sliceRows = () =>
  db
    .select()
    .from(schema.ingestionChunks)
    .where(eq(schema.ingestionChunks.sourceId, scope.sourceId));

describe("Appending to a source", () => {
  beforeEach(async () => {
    scope = await seedWorkerScope();
    embedded = [];
    scheduled = 0;
  });

  afterEach(async () => {
    await cleanupWorkerScopes([scope]);
  });

  test("merges a short append into the last chunk and re-embeds only it", async () => {
    await ingest("First turn.", "create");
    embedded = [];
    const second = await ingest("Second turn.");

    const chunks = await chunkRows();
    expect(chunks.map((c) => c.rawText)).toEqual(["First turn.\nSecond turn."]);
    expect(embedded).toEqual(["First turn.\nSecond turn."]);
    const slice = (await sliceRows()).find((s) => s.ingestionId === second);
    expect(
      chunks[0]?.rawText.slice(slice?.chunkStartOffset, slice?.chunkEndOffset),
    ).toBe("Second turn.");
    expect((await getIngestion(second)).totalChunks).toBe(1);
  });

  test("spills overflow into new chunks without exceeding CHUNK_SIZE", async () => {
    await ingest("Opening note.", "create");
    const long = await ingest("word ".repeat(600));

    const chunks = await chunkRows();
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.rawText.length <= CHUNK_SIZE)).toBe(true);
    expect(chunks.map((c) => c.chunkIndex)).toEqual(chunks.map((_, i) => i));
    expect((await getIngestion(long)).totalChunks).toBe(chunks.length);
  });

  test("concurrent appends lose no text", async () => {
    await ingest("Start.", "create");
    const turns = ["Alpha.", "Bravo.", "Charlie.", "Delta."];
    await Promise.all(turns.map((turn) => ingest(turn)));

    const text = (await chunkRows()).map((c) => c.rawText).join("\n");
    expect(text.split("\n").sort()).toEqual(["Start.", ...turns].sort());
  });

  test("a repeat of the whole source writes nothing", async () => {
    await ingest("Line one.\nLine two.", "create");
    embedded = [];
    const repeat = await ingest("Line one.\r\nLine two.\n");

    expect(embedded).toEqual([]);
    expect(await chunkRows()).toHaveLength(1);
    expect(await sliceRows()).toHaveLength(1);
    expect((await getIngestion(repeat)).status).toBe("completed");
  });

  test("a memory repeat of only_rag content makes it pending for dreaming", async () => {
    const first = await ingest("Reference text.", "create", "only_rag");
    expect(scheduled).toBe(0);
    await ingest("Reference text.");

    const [slice] = await sliceRows();
    expect(slice?.dreamStatus).toBe("pending");
    expect(slice?.taskType).toBe("memory");
    expect(slice?.dreamPendingAt).not.toBeNull();
    expect((await getIngestion(first)).dreamingStatus).toBe("pending");
    expect(scheduled).toBe(1);
  });
});

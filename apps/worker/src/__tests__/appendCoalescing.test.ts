import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { asc, db, eq, schema } from "@whimsync/db";
import { DelayedError } from "bullmq";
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

interface IngestOptions {
  /** Upload as this file, kept in object storage, instead of inline text. */
  fileName?: string;
  cachedIngestionId?: string;
  /** Runs once the job has read its settings, before it plans the append. */
  beforePlan?: () => Promise<unknown>;
  /** Holds the embedding call back, as a slow provider would. */
  embedDelayMs?: number;
}

const stored = new Map<string, string>();
let storageReads = 0;

async function createIngestion(
  text: string,
  operation: "create" | "append" = "append",
  taskType: "memory" | "only_rag" = "memory",
  { fileName }: IngestOptions = {},
): Promise<string> {
  const key = fileName ? `test/${crypto.randomUUID()}/${fileName}` : null;
  if (key) stored.set(key, text);
  const [ingestion] = await db
    .insert(schema.ingestions)
    .values({
      orgId: scope.orgId,
      workspaceId: scope.workspaceId,
      sourceId: scope.sourceId,
      sourceType: key ? "text_file" : "inline_text",
      rawText: key ? null : text,
      rawStorageKey: key,
      fileName,
      operation,
      taskType,
    })
    .returning({ id: schema.ingestions.id });
  return ingestion.id;
}

/** Runs an ingestion's chunking job, again whenever it defers, like the queue. */
async function runJob(
  ingestionId: string,
  text: string,
  { fileName, embedDelayMs, cachedIngestionId, beforePlan }: IngestOptions = {},
): Promise<string> {
  const extension = fileName
    ? fileName.slice(fileName.lastIndexOf("."))
    : ".txt";
  for (;;) {
    try {
      await handleChunkingJob(
        {
          id: ingestionId,
          data: {
            orgId: scope.orgId,
            workspaceId: scope.workspaceId,
            sourceId: scope.sourceId,
            ingestionId,
            sourceType: "inline_text",
            rawTextInline: text,
            fileExtension: extension,
            cachedIngestionId,
          },
          attemptsMade: 0,
          opts: {},
        },
        {
          repo: beforePlan
            ? Object.assign(Object.create(chunkerRepository), {
                getAppendContext: async (sourceId: string) => {
                  await beforePlan();
                  return chunkerRepository.getAppendContext(sourceId);
                },
              })
            : chunkerRepository,
          getObjectAsString: async (key) => {
            storageReads++;
            return stored.get(key) ?? "";
          },
          split: (source, options) => chunkerEngine.process(source, options),
          embedBatch: async (texts) => {
            if (embedDelayMs) await Bun.sleep(embedDelayMs);
            embedded.push(...texts);
            return texts.map(() => Array(768).fill(0.1));
          },
          schedule: async () => {
            scheduled++;
            return { delayMs: 0, scheduled: true };
          },
          defer: async () => {
            throw new DelayedError();
          },
          queue: {} as never,
          scheduleConfig: {} as never,
        },
      );
      return ingestionId;
    } catch (err) {
      if (!(err instanceof DelayedError)) throw err;
      await Bun.sleep(10);
    }
  }
}

async function ingest(
  text: string,
  operation: "create" | "append" = "append",
  taskType: "memory" | "only_rag" = "memory",
  options: IngestOptions = {},
): Promise<string> {
  const id = await createIngestion(text, operation, taskType, options);
  return runJob(id, text, options);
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
    storageReads = 0;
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

  const contents = async () =>
    (await chunkRows()).map((c) => c.rawText).join("\n");

  test("stores appends in the order sent, not the order they finish", async () => {
    await ingest("Start.", "create");
    const first = await createIngestion("sent first");
    const second = await createIngestion("sent second");

    await Promise.all([
      runJob(first, "sent first", { embedDelayMs: 50 }),
      runJob(second, "sent second"),
    ]);

    expect(await contents()).toBe("Start.\nsent first\nsent second");
  });

  test("an append waits for the create, so a later repeat of it is kept", async () => {
    const create = await createIngestion("alpha", "create");
    const append = await createIngestion("beta");
    await Promise.all([
      runJob(append, "beta"),
      runJob(create, "alpha", { embedDelayMs: 50 }),
    ]);

    await ingest("alpha");

    expect((await contents()).split("\n")).toEqual(["alpha", "beta", "alpha"]);
  });

  test("a repeat of everything appended so far writes nothing", async () => {
    await ingest("alpha", "create");
    await ingest("beta");
    await ingest("alpha\nbeta");

    expect(await contents()).toBe("alpha\nbeta");
  });

  test("does not re-read stored files to append to a source", async () => {
    await ingest("One.", "create", "memory", { fileName: "a.txt" });
    await ingest("Two.", "append", "memory", { fileName: "b.txt" });
    storageReads = 0;

    await ingest("A third, longer than the rest.");

    expect(storageReads).toBe(0);
  });

  test("keeps exact offsets for CRLF text that overflows the last chunk", async () => {
    await ingest("Opening note.", "create");
    const text = "word word word\r\n".repeat(300);
    const id = await ingest(text);

    const overflow = (await chunkRows()).slice(1);
    expect(overflow.length).toBeGreaterThan(0);
    for (const chunk of overflow) {
      expect(chunk.offsetsApproximate).toBe(false);
      expect(
        text.slice(chunk.chunkStartOffset, chunk.chunkEndOffset),
      ).toContain(chunk.rawText.slice(0, 40));
      expect(chunk.chunkStartOffset).toBeGreaterThan(0);
    }
    expect((await getIngestion(id)).status).toBe("completed");
  });

  test("does not merge prose into a chunk of a CSV file", async () => {
    await ingest("name,age\nAda,36", "create", "memory", {
      fileName: "people.csv",
    });
    await ingest("A note about Ada.");

    expect(await chunkRows()).toHaveLength(2);
  });

  test("reuses cached chunks and embeddings in another source", async () => {
    const text = "word ".repeat(600);
    const first = await ingest(text, "create");
    const original = await chunkRows();
    const donor = scope;
    scope = await seedWorkerScope();
    // Same workspace, different source
    const [source] = await db
      .insert(schema.sources)
      .values({ orgId: donor.orgId, workspaceId: donor.workspaceId })
      .returning({ id: schema.sources.id });
    const other = scope;
    scope = { ...donor, sourceId: source.id };
    embedded = [];

    await ingest(text, "create", "memory", { cachedIngestionId: first });

    expect(embedded).toEqual([]);
    expect((await chunkRows()).map((c) => c.rawText)).toEqual(
      original.map((c) => c.rawText),
    );
    await cleanupWorkerScopes([other]);
    scope = donor;
  });

  test("does not reuse a chunk that also holds another ingestion's text", async () => {
    const first = await ingest("Shared opening.", "create");
    await ingest("Private follow-up.");

    expect(
      await chunkerRepository.loadReusableChunks(first, scope.workspaceId),
    ).toBeNull();
  });

  test("an upgrade job makes an indexed only_rag ingestion pending", async () => {
    const first = await ingest("Reference text.", "create", "only_rag");
    const [ingestion] = await db
      .update(schema.ingestions)
      .set({ taskType: "memory" })
      .where(eq(schema.ingestions.id, first))
      .returning();
    expect(ingestion?.status).toBe("completed");

    await handleChunkingJob(
      {
        id: "upgrade",
        data: {
          orgId: scope.orgId,
          workspaceId: scope.workspaceId,
          sourceId: scope.sourceId,
          ingestionId: first,
          sourceType: "text_file",
          upgradeToMemory: true,
        },
        attemptsMade: 0,
        opts: {},
      },
      {
        repo: chunkerRepository,
        schedule: async () => {
          scheduled++;
          return { delayMs: 0, scheduled: true };
        },
        queue: {} as never,
        scheduleConfig: {} as never,
      } as never,
    );

    expect((await sliceRows())[0]?.dreamStatus).toBe("pending");
    expect((await getIngestion(first)).dreamingStatus).toBe("pending");
    expect(scheduled).toBe(1);
  });

  const switchToMemory = (id: string) =>
    db
      .update(schema.ingestions)
      .set({ taskType: "memory" })
      .where(eq(schema.ingestions.id, id));

  const upgrade = (ingestionId: string, repo: object = chunkerRepository) =>
    handleChunkingJob(
      {
        id: "upgrade",
        data: {
          orgId: scope.orgId,
          workspaceId: scope.workspaceId,
          sourceId: scope.sourceId,
          ingestionId,
          sourceType: "text_file",
          upgradeToMemory: true,
        },
        attemptsMade: 0,
        opts: {},
      },
      {
        repo,
        schedule: async () => ({ delayMs: 0, scheduled: true }),
        queue: {},
        scheduleConfig: {},
      } as never,
    );

  test("honours a switch to memory made while a repeat is being indexed", async () => {
    await ingest("Reference text.", "create", "only_rag");
    const repeat = await createIngestion(
      "Reference text.",
      "append",
      "only_rag",
    );

    await runJob(repeat, "Reference text.", {
      beforePlan: () => switchToMemory(repeat),
    });

    expect((await sliceRows())[0]?.dreamStatus).toBe("pending");
  });

  test("upgrading a repeat upgrades the content it repeated", async () => {
    await ingest("Reference text.", "create", "only_rag");
    const repeat = await ingest("Reference text.", "append", "only_rag");
    await switchToMemory(repeat);

    await upgrade(repeat);

    expect((await sliceRows())[0]?.dreamStatus).toBe("pending");
  });

  test("a failed upgrade can be asked for again", async () => {
    const first = await ingest("Reference text.", "create", "only_rag");
    await switchToMemory(first);
    const broken = Object.assign(Object.create(chunkerRepository), {
      upgradeIngestion: async () => {
        throw new Error("database gone");
      },
    });

    await expect(upgrade(first, broken)).rejects.toThrow("database gone");

    expect((await getIngestion(first)).taskType).toBe("only_rag");
  });
});

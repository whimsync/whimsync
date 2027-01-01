import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  type Mock,
  spyOn,
  test,
} from "bun:test";
import { db, schema } from "@whimsync/db";
import { eq } from "drizzle-orm";
import { app } from "../index";
import { chunkingQueue, documentParsingQueue } from "../lib/queue";
import { memoryIngestService } from "../services/memoryIngestService";
import { orgService } from "../services/orgService";
import { storageService } from "../services/storageService";
import { userService } from "../services/userService";
import { cleanupUsersAndOrgs } from "./testUtils";

const testClerkId = `memory-test-user-${crypto.randomUUID()}`;
let orgId: string;
let workspaceId: string;

/** In-memory stand-in for MinIO, so tests never touch the real bucket. */
const objects = new Map<string, number>();
const spies: { mockRestore: () => void }[] = [];

function textFile(name: string, content: string) {
  return new File([content], name, { type: "text/markdown" });
}

function pdfFile(name: string, marker: string) {
  return new File([`%PDF-1.4\n% ${marker}\n%%EOF\n`], name, {
    type: "application/pdf",
  });
}

function ingest(
  files: File[],
  options: Partial<Parameters<typeof memoryIngestService.ingestFiles>[0]> = {},
) {
  return memoryIngestService.ingestFiles({
    orgId,
    workspaceId,
    userId: testClerkId,
    mode: "append",
    files,
    ...options,
  });
}

async function getSource(id: string) {
  const [source] = await db
    .select()
    .from(schema.sources)
    .where(eq(schema.sources.id, id));
  return source;
}

async function getIngestion(id: string) {
  const [ingestion] = await db
    .select()
    .from(schema.ingestions)
    .where(eq(schema.ingestions.id, id));
  return ingestion;
}

describe("memoryIngestService.ingestFiles", () => {
  beforeAll(async () => {
    await userService.findOrProvisionUser({
      id: testClerkId,
      email: `uploads-${testClerkId}@whimsync.test`,
      name: "Upload Test User",
    });
    orgId = (await orgService.getUserOrgs(testClerkId))[0].id;
    const workspace = await orgService.resolveWorkspace(orgId);
    if (!workspace) throw new Error("default workspace missing");
    workspaceId = workspace.id;
  });

  beforeEach(() => {
    objects.clear();
    spies.push(
      spyOn(storageService, "uploadFile").mockImplementation(
        async (_buffer, name, scope) => {
          const key = `uploads/${scope.orgId}/${scope.workspaceId}/${scope.ingestionId}/raw.${name.split(".").pop()}`;
          objects.set(key, Date.now());
          return key;
        },
      ),
      spyOn(storageService, "listKeys").mockImplementation(async (prefix) =>
        [...objects.keys()].filter((k) => k.startsWith(prefix)),
      ),
      spyOn(storageService, "deleteObjects").mockImplementation(
        async (keys) => {
          for (const key of keys) objects.delete(key);
        },
      ),
      // biome-ignore lint/suspicious/noExplicitAny: queue stubs return no job
      spyOn(chunkingQueue, "add").mockResolvedValue(undefined as any),
      // biome-ignore lint/suspicious/noExplicitAny: queue stubs return no job
      spyOn(documentParsingQueue, "add").mockResolvedValue(undefined as any),
    );
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  afterAll(async () => {
    // Queues are stubbed; the shared Redis connection is closed by the
    // route tests that use it
    await cleanupUsersAndOrgs([testClerkId]);
  });

  test("leaves an untitled source for the chunker to title; appends keep the title", async () => {
    const [untitled] = await ingest([textFile("untitled.md", "# Zero")]);
    expect((await getSource(untitled.sourceId)).title).toBeNull();

    const [first] = await ingest([textFile("notes.md", "# One")], {
      title: "Notes",
    });
    expect((await getSource(first.sourceId)).title).toBe("Notes");

    await ingest([textFile("other.md", "# Two"), textFile("third.md", "# 3")], {
      sourceId: first.sourceId,
    });
    expect((await getSource(first.sourceId)).title).toBe("Notes");

    await ingest([textFile("fourth.md", "# Four")], {
      sourceId: first.sourceId,
      title: "Renamed",
    });
    expect((await getSource(first.sourceId)).title).toBe("Renamed");
  });

  test("persists taskType and dreaming for each uploaded file (service)", async () => {
    const [defaults] = await ingest([textFile("default.md", "# Defaults")]);
    expect((await getIngestion(defaults.ingestionId)).taskType).toBe("memory");
    expect((await getIngestion(defaults.ingestionId)).dreaming).toBe("dynamic");

    const [rag] = await ingest([textFile("rag.md", "# Search only")], {
      taskType: "only_rag",
      dreaming: "instant",
    });
    const ingestion = await getIngestion(rag.ingestionId);
    expect(ingestion.taskType).toBe("only_rag");
    expect(ingestion.dreaming).toBe("instant");
  });

  test("POST /v1/memories/upload accepts taskType and dreaming form fields", async () => {
    const form = new FormData();
    form.append("file", textFile("form.md", "# Form upload"));
    form.append("taskType", "only_rag");
    form.append("dreaming", "instant");
    const res = await app.request("/v1/memories/upload", {
      method: "POST",
      headers: { "x-test-clerk-user-id": testClerkId, "x-org-id": orgId },
      body: form,
    });
    expect(res.status).toBe(202);
    // biome-ignore lint/suspicious/noExplicitAny: Test JSON payload inspection
    const json = (await res.json()) as any;
    const ingestion = await getIngestion(json.data.results[0].ingestionId);
    expect(ingestion.taskType).toBe("only_rag");
    expect(ingestion.dreaming).toBe("instant");

    const bad = new FormData();
    bad.append("file", textFile("bad.md", "# Bad"));
    bad.append("taskType", "summarize");
    const badRes = await app.request("/v1/memories/upload", {
      method: "POST",
      headers: { "x-test-clerk-user-id": testClerkId, "x-org-id": orgId },
      body: bad,
    });
    expect(badRes.status).toBe(400);
  });

  test("append metadata is merged into the source and copied to its existing claims only", async () => {
    const metadata = { team: "core", draft: true };
    const [first] = await ingest([textFile("a.md", "# A")], { metadata });
    const [other] = await ingest([textFile("b.md", "# B")], { metadata });
    await db.insert(schema.memoryClaims).values(
      (
        [
          [first.sourceId, "active"],
          [first.sourceId, "superseded"],
          [first.sourceId, "pending_review"],
          [other.sourceId, "active"],
        ] as const
      ).map(([sourceId, status]) => ({
        orgId,
        workspaceId,
        sourceId,
        content: `A ${status} claim.`,
        kind: "fact" as const,
        status,
        metadata,
      })),
    );
    const claimMetadata = async (sourceId: string) =>
      (
        await db
          .select({ metadata: schema.memoryClaims.metadata })
          .from(schema.memoryClaims)
          .where(eq(schema.memoryClaims.sourceId, sourceId))
      ).map((c) => c.metadata);

    await ingest([textFile("a2.md", "# A2")], {
      sourceId: first.sourceId,
      metadata: { draft: false, stage: "review" },
    });
    const merged = { team: "core", draft: false, stage: "review" };
    expect((await getSource(first.sourceId)).metadata).toEqual(merged);
    expect(await claimMetadata(first.sourceId)).toEqual([
      merged,
      merged,
      merged,
    ]);
    expect(await claimMetadata(other.sourceId)).toEqual([metadata]);

    await ingest([textFile("a3.md", "# A3")], { sourceId: first.sourceId });
    expect(await claimMetadata(first.sourceId)).toEqual([
      merged,
      merged,
      merged,
    ]);

    await ingest([textFile("a4.md", "# A4")], {
      sourceId: first.sourceId,
      mode: "replace",
      metadata: { team: "search" },
    });
    expect((await getSource(first.sourceId)).metadata).toEqual({
      team: "search",
    });
    expect(await claimMetadata(first.sourceId)).toEqual([]);
  });

  test("replace resets title, metadata and summary and releases old artifacts", async () => {
    const customId = `doc_${crypto.randomUUID()}`;
    const [first] = await ingest([textFile("v1.md", "# Version one")], {
      customId,
      title: "Version one",
      metadata: { team: "core", draft: true },
    });
    await db
      .update(schema.sources)
      .set({ summary: "Old summary" })
      .where(eq(schema.sources.id, first.sourceId));
    const oldKey = (await getIngestion(first.ingestionId)).rawStorageKey;
    // A parser artifact under the old ingestion's prefix
    objects.set(oldKey?.replace("raw.md", "document.md") ?? "", Date.now());

    const [second] = await ingest([textFile("v2.md", "# Version two")], {
      customId,
      mode: "replace",
      metadata: { team: "search" },
    });

    const source = await getSource(first.sourceId);
    expect(second.sourceId).toBe(first.sourceId);
    expect(source.metadata).toEqual({ team: "search" });
    expect(source.summary).toBeNull();
    expect(source.title).toBeNull();
    expect(await getIngestion(first.ingestionId)).toBeUndefined();
    expect(
      [...objects.keys()].filter((k) => k.includes(first.ingestionId)),
    ).toEqual([]);
    expect(
      objects.has((await getIngestion(second.ingestionId)).rawStorageKey ?? ""),
    ).toBe(true);
  });

  test("reuses parsed Markdown only at the same tier", async () => {
    const pdf = () => pdfFile("report.pdf", crypto.randomUUID());
    const bytes = await pdf().arrayBuffer();
    const file = (name: string) =>
      new File([bytes], name, { type: "application/pdf" });

    const [original] = await ingest([file("report.pdf")], { tier: "max" });
    const parsed = await getIngestion(original.ingestionId);
    const markdownKey = parsed.rawStorageKey?.replace("raw.pdf", "document.md");
    await db
      .update(schema.ingestions)
      .set({ markdownStorageKey: markdownKey, status: "completed" })
      .where(eq(schema.ingestions.id, original.ingestionId));
    const uploads = (
      storageService.uploadFile as Mock<typeof storageService.uploadFile>
    ).mock.calls.length;

    const [balanced] = await ingest([file("copy.pdf")], { tier: "balanced" });
    const [max] = await ingest([file("copy2.pdf")], { tier: "max" });

    // Raw bytes are shared either way; no second upload happens.
    // A `max` parse serves a `balanced` request
    expect(
      (storageService.uploadFile as Mock<typeof storageService.uploadFile>).mock
        .calls.length,
    ).toBe(uploads);
    expect(balanced.parseCacheHit).toBe(true);
    expect((await getIngestion(balanced.ingestionId)).parsingTier).toBe("max");
    expect((await getIngestion(balanced.ingestionId)).rawStorageKey).toBe(
      parsed.rawStorageKey,
    );
    expect(max.parseCacheHit).toBe(true);
    expect((await getIngestion(max.ingestionId)).markdownStorageKey).toBe(
      markdownKey ?? null,
    );
  });

  test("Markdown with unread pages is parsed again, and a complete parse is preferred", async () => {
    const id = crypto.randomUUID();
    const file = () => new File([`%PDF-1.4 ${id}`], "scan.pdf");
    const finishParse = (ingestionId: string, failedPages: number[]) =>
      db
        .update(schema.ingestions)
        .set({
          markdownStorageKey: `uploads/${ingestionId}/document.md`,
          status: "completed",
          parseMetadata: { failed_pages: failedPages },
        })
        .where(eq(schema.ingestions.id, ingestionId));

    const [partial] = await ingest([file()]);
    await finishParse(partial.ingestionId, [1, 2]);

    const [second] = await ingest([file()]);
    expect(second.parseCacheHit).toBe(false);
    const row = await getIngestion(second.ingestionId);
    expect(row.markdownStorageKey).toBeNull();
    expect(row.rawStorageKey).toBe(
      (await getIngestion(partial.ingestionId)).rawStorageKey,
    );
    const [third] = await ingest([file()]);

    // The complete parse wins even though a partial one is newer
    await finishParse(second.ingestionId, []);
    await finishParse(third.ingestionId, [1]);
    const [fourth] = await ingest([file()]);
    expect(fourth.parseCacheHit).toBe(true);
    expect((await getIngestion(fourth.ingestionId)).markdownStorageKey).toBe(
      `uploads/${second.ingestionId}/document.md`,
    );
  });

  test("a `max` re-upload of a `balanced` file in the same source parses again", async () => {
    const id = crypto.randomUUID();
    const file = () => new File([`%PDF-1.4 ${id}`], "upgrade.pdf");
    const target = { customId: `doc_${id}` };

    const [balanced] = await ingest([file()], target);
    const [max] = await ingest([file()], { ...target, tier: "max" });
    const [again] = await ingest([file()], target);

    expect(max.status).toBe("processing");
    expect(max.ingestionId).not.toBe(balanced.ingestionId);
    expect(again.status).toBe("existing");
  });

  test("a `memory` re-upload of `only_rag` bytes queues the upgrade once indexed", async () => {
    const content = `# Upgrade ${crypto.randomUUID()}`;
    const customId = `doc_${crypto.randomUUID()}`;
    const upload = (taskType: "memory" | "only_rag") =>
      ingest([textFile("upgrade.md", content)], { customId, taskType });
    const jobs = () =>
      (chunkingQueue.add as Mock<typeof chunkingQueue.add>).mock.calls.map(
        (call) => call[1],
      );

    const [first] = await upload("only_rag");
    await db
      .update(schema.ingestions)
      .set({ status: "completed" })
      .where(eq(schema.ingestions.id, first.ingestionId));
    const [second] = await upload("memory");
    await upload("memory");

    expect(second.status).toBe("existing");
    expect((await getIngestion(first.ingestionId)).taskType).toBe("memory");
    expect(jobs().filter((job) => job.upgradeToMemory)).toEqual([
      expect.objectContaining({ ingestionId: first.ingestionId }),
    ]);
  });

  test("a `memory` re-upload retries an upgrade whose dreaming failed to schedule", async () => {
    const content = `# Stalled ${crypto.randomUUID()}`;
    const customId = `doc_${crypto.randomUUID()}`;
    const upload = (taskType: "memory" | "only_rag") =>
      ingest([textFile("stalled.md", content)], { customId, taskType });
    const upgrades = () =>
      (chunkingQueue.add as Mock<typeof chunkingQueue.add>).mock.calls
        .map((call) => call[1])
        .filter((job) => job.upgradeToMemory);

    const [first] = await upload("only_rag");
    // The upgrade ran, but every attempt to schedule dreaming failed
    await db
      .update(schema.ingestions)
      .set({
        status: "completed",
        taskType: "memory",
        dreamingStatus: "failed",
      })
      .where(eq(schema.ingestions.id, first.ingestionId));
    const [again] = await upload("memory");

    expect(again.status).toBe("existing");
    expect(upgrades()).toEqual([
      expect.objectContaining({ ingestionId: first.ingestionId }),
    ]);
    expect((await getIngestion(first.ingestionId)).taskType).toBe("memory");
  });

  test("an upgrade that cannot be queued fails only its own file", async () => {
    const content = `# Upgrade ${crypto.randomUUID()}`;
    const customId = `doc_${crypto.randomUUID()}`;
    const [first] = await ingest([textFile("old.md", content)], {
      customId,
      taskType: "only_rag",
    });
    await db
      .update(schema.ingestions)
      .set({ status: "completed" })
      .where(eq(schema.ingestions.id, first.ingestionId));
    (chunkingQueue.add as Mock<typeof chunkingQueue.add>).mockImplementation(
      async (_name, job) => {
        if (job.upgradeToMemory) throw new Error("redis down");
        // biome-ignore lint/suspicious/noExplicitAny: queue stubs return no job
        return undefined as any;
      },
    );

    const results = await ingest(
      [
        textFile("old.md", content),
        textFile("new.md", `# New ${crypto.randomUUID()}`),
      ],
      { customId, taskType: "memory" },
    );

    expect(results.map((r) => r.status)).toEqual(["failed", "processing"]);
    // The switch is undone, so uploading it again can retry
    expect((await getIngestion(first.ingestionId)).taskType).toBe("only_rag");
  });

  test("replace keeps artifacts another source still references", async () => {
    const content = `# Shared ${crypto.randomUUID()}`;
    const customId = `doc_${crypto.randomUUID()}`;
    const [owner] = await ingest([textFile("shared.md", content)], {
      customId,
    });
    const [borrower] = await ingest([textFile("shared.md", content)]);
    const sharedKey = (await getIngestion(owner.ingestionId)).rawStorageKey;
    expect((await getIngestion(borrower.ingestionId)).rawStorageKey).toBe(
      sharedKey,
    );

    await ingest([textFile("new.md", `# New ${crypto.randomUUID()}`)], {
      customId,
      mode: "replace",
    });

    expect(objects.has(sharedKey ?? "")).toBe(true);
  });

  test("deleting a source removes its files, but not those another source uses", async () => {
    const remove = async (id: string) =>
      (
        await app.request(`/v1/sources/${id}?workspace=default`, {
          method: "DELETE",
          headers: { "x-test-clerk-user-id": testClerkId, "x-org-id": orgId },
        })
      ).status;
    const content = `# Shared ${crypto.randomUUID()}`;
    const [owner] = await ingest([textFile("shared.md", content)]);
    const [borrower] = await ingest([textFile("shared.md", content)]);
    const [own] = await ingest(
      [textFile("own.md", `# Own ${crypto.randomUUID()}`)],
      { sourceId: owner.sourceId },
    );
    const sharedKey = (await getIngestion(owner.ingestionId)).rawStorageKey;
    const ownKey = (await getIngestion(own.ingestionId)).rawStorageKey;
    expect(objects.has(ownKey ?? "")).toBe(true);

    expect(await remove(owner.sourceId)).toBe(200);
    expect(await getIngestion(own.ingestionId)).toBeUndefined();
    expect(objects.has(ownKey ?? "")).toBe(false);
    expect(objects.has(sharedKey ?? "")).toBe(true);
    expect((await getIngestion(borrower.ingestionId)).rawStorageKey).toBe(
      sharedKey,
    );
  });

  test("an upload to a source deleted meanwhile is a conflict, and leaves no file", async () => {
    const customId = `doc_${crypto.randomUUID()}`;
    const [first] = await ingest([textFile("a.md", "# First")], { customId });
    for (const mode of ["append", "replace"] as const) {
      const [target] = await ingest([textFile("a.md", `# ${mode}`)], {
        customId: `${customId}_${mode}`,
      });
      const stored = objects.size;
      // Holds the row until the upload waits on it, then commits the delete
      let upload: Promise<unknown> = Promise.resolve();
      await db.transaction(async (tx) => {
        await tx
          .delete(schema.sources)
          .where(eq(schema.sources.id, target.sourceId));
        upload = ingest([textFile("b.md", `# Late ${mode}`)], {
          sourceId: target.sourceId,
          mode,
        }).catch((err) => err);
        await Bun.sleep(200);
      });
      expect(await upload).toMatchObject({ code: "CONFLICT", status: 409 });
      expect(objects.size).toBe(stored);
    }
    expect(await getSource(first.sourceId)).toBeDefined();
  });

  test("bytes already in the source are reported as existing, without an upload left behind", async () => {
    const content = `# Duplicate ${crypto.randomUUID()}`;
    const [first] = await ingest([textFile("dup.md", content)]);
    const before = objects.size;

    const [again] = await ingest([textFile("dup.md", content)], {
      sourceId: first.sourceId,
    });

    expect(again.status).toBe("existing");
    expect(again.ingestionId).toBe(first.ingestionId);
    expect(objects.size).toBe(before);
  });

  test("an upload whose transaction fails is discarded", async () => {
    const failing = spyOn(db, "transaction").mockRejectedValueOnce(
      new Error("database unavailable"),
    );
    spies.push(failing);

    let rejection: unknown;
    try {
      await ingest([textFile("lost.md", `# Lost ${crypto.randomUUID()}`)]);
    } catch (err) {
      rejection = err;
    }
    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toContain("database unavailable");
    expect(objects.size).toBe(0);
  });
});

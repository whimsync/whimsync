import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { exportKey } from "@whimsync/core";
import { db, eq, schema, sql } from "@whimsync/db";
import {
  cleanUpExports,
  type ExportStorage,
  exportLines,
  failExport,
  runExport,
} from "../exports/memoryExport";
import {
  cleanupWorkerScopes,
  seedChunk,
  seedWorkerScope,
  type WorkerTestScope,
} from "./testUtils";

const jobs = schema.exports;
const { memoryClaims } = schema;
let scope: WorkerTestScope;
let empty: WorkerTestScope;

const own = () => ({ orgId: scope.orgId, workspaceId: scope.workspaceId });

async function addExport(
  values: Partial<typeof jobs.$inferInsert> = {},
  from = scope,
) {
  const [row] = await db
    .insert(jobs)
    .values({ orgId: from.orgId, workspaceId: from.workspaceId, ...values })
    .returning();
  return row;
}

async function addMemory(
  content: string,
  values: Partial<typeof memoryClaims.$inferInsert> = {},
) {
  const [row] = await db
    .insert(memoryClaims)
    .values({
      ...own(),
      sourceId: scope.sourceId,
      content,
      kind: "fact",
      status: "active",
      ...values,
    })
    .returning();
  return row;
}

const exportRow = async (id: string) =>
  (await db.select().from(jobs).where(eq(jobs.id, id)))[0];

/** Keeps files in memory. */
function fakeStorage() {
  const files = new Map<string, string>();
  const storage: ExportStorage = {
    async uploadFromPath(key, path) {
      files.set(key, await Bun.file(path).text());
    },
    async deleteObjects(keys) {
      for (const key of keys) files.delete(key);
    },
    async *listObjects(prefix) {
      for (const key of [...files.keys()].sort()) {
        if (key.startsWith(prefix)) yield { key };
      }
    },
  };
  return { files, storage };
}

const parse = (text = "") =>
  text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

beforeAll(async () => {
  scope = await seedWorkerScope();
  empty = await seedWorkerScope();
});
afterAll(() => cleanupWorkerScopes([scope, empty]));

describe("Memory exports", () => {
  test("write current memories with quotes and history, and others on request", async () => {
    const chunk = await seedChunk(scope, "Ada lives in\nParis now.");
    const old = await addMemory("Ada lives in Rome", { status: "superseded" });
    const current = await addMemory("Ada lives in Paris\u2028now");
    const expired = await addMemory("Expired", {
      forgetAfter: new Date(Date.now() - 1000),
    });
    const retracted = await addMemory("Retracted", { status: "retracted" });
    await addMemory("Pending", { status: "pending_review" });
    await db.insert(schema.evidence).values({
      claimId: current.id,
      chunkId: chunk.chunkId,
      startOffset: 13,
      endOffset: 18,
      excerpt: "Paris",
    });
    await db.insert(schema.memoryRelationships).values({
      ...own(),
      sourceClaimId: current.id,
      targetClaimId: old.id,
      relation: "UPDATES",
      reason: "Moved",
    });

    const { files, storage } = fakeStorage();
    const job = await addExport();
    await runExport(job.id, storage);
    const text = files.get(exportKey(job)) ?? "";
    const [memory, ...rest] = parse(text);
    expect(rest).toEqual([]);
    expect(memory).toMatchObject({
      id: current.id,
      content: "Ada lives in Paris\u2028now",
      status: "active",
      source: { id: scope.sourceId, customId: null },
      quotes: [{ excerpt: "Paris", chunkId: chunk.chunkId, startOffset: 13 }],
      replaces: [{ memoryId: old.id, reason: "Moved" }],
      replacedBy: [],
    });
    expect(text).not.toContain("embedding");
    const done = await exportRow(job.id);
    expect(done).toMatchObject({
      status: "completed",
      memoryCount: 1,
      sizeBytes: Buffer.byteLength(text),
    });
    expect(done.expiresAt?.getTime()).toBeGreaterThan(Date.now() + 6 * 864e5);

    const all = await addExport({ includeInactive: true });
    await runExport(all.id, storage);
    const byId = new Map(
      parse(files.get(exportKey(all))).map((m) => [m.id, m]),
    );
    expect(byId.size).toBe(4);
    expect(byId.get(old.id)).toMatchObject({
      status: "superseded",
      replacedBy: [{ memoryId: current.id }],
    });
    expect(byId.get(expired.id).status).toBe("expired");
    expect(byId.get(retracted.id).status).toBe("retracted");

    // Done, so a repeated job does nothing
    files.clear();
    await runExport(job.id, storage);
    expect(files.size).toBe(0);
  });

  test("are one snapshot over several pages", async () => {
    for (let i = 0; i < 5; i++) await addMemory(`Page ${i}`);
    const job = await addExport();
    const before = await db.$count(
      memoryClaims,
      sql`${memoryClaims.workspaceId} = ${scope.workspaceId} AND ${memoryClaims.status} = 'active' AND ${memoryClaims.forgetAfter} IS NULL`,
    );
    const lines: { content: string }[] = [];
    await db.transaction(
      async (tx) => {
        for await (const page of exportLines(job, tx, 2)) {
          if (lines.length === 0) {
            await addMemory("Late", {
              id: "ffffffff-ffff-4fff-bfff-ffffffffffff",
            });
            await db
              .update(memoryClaims)
              .set({ status: "retracted" })
              .where(eq(memoryClaims.content, "Page 4"));
          }
          lines.push(...parse(page.text));
        }
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    expect(lines).toHaveLength(before);
    const contents = lines.map((l) => l.content);
    expect(contents).toContain("Page 4");
    expect(contents).not.toContain("Late");
    await failExport(job.id);
  });

  test("a failed upload can be retried, then fails with a safe message", async () => {
    const { files, storage } = fakeStorage();
    const broken = {
      ...storage,
      uploadFromPath: () => Promise.reject(new Error("secret host")),
    };
    const job = await addExport();
    await expect(runExport(job.id, broken)).rejects.toThrow("secret host");
    expect((await exportRow(job.id)).status).toBe("running");
    await runExport(job.id, storage);
    expect(files.size).toBe(1);

    const other = await addExport();
    await failExport(other.id);
    const row = await exportRow(other.id);
    expect(row.status).toBe("failed");
    expect(row.errorMessage).not.toContain("secret");
  });

  test("a workspace deleted meanwhile leaves no file", async () => {
    const gone = await seedWorkerScope();
    const { files, storage } = fakeStorage();
    const job = await addExport({}, gone);
    await runExport(job.id, {
      ...storage,
      async uploadFromPath(...args) {
        await storage.uploadFromPath(...args);
        await cleanupWorkerScopes([gone]);
      },
    });
    expect(files.size).toBe(0);
  });

  test("cleanup deletes files that expired or lost their row, and fails stuck exports", async () => {
    const { files, storage } = fakeStorage();
    const at = (hours: number) => new Date(Date.now() + hours * 36e5);
    const kept = await addExport({ status: "completed", expiresAt: at(1) });
    const running = await addExport({ status: "running" });
    const expired = await addExport({ status: "completed", expiresAt: at(-1) });
    const failed = await addExport({ status: "failed" });
    const old = await addExport({
      status: "completed",
      createdAt: at(-31 * 24),
      expiresAt: at(-24 * 24),
    });
    const stuck = await addExport({ createdAt: at(-7) }, empty);
    const orphan = { ...own(), id: randomUUID() };
    for (const row of [kept, running, expired, failed, old, stuck, orphan]) {
      files.set(exportKey(row), "x");
    }
    files.set("exports/readme.txt", "x");
    files.set(`uploads/a/b/${orphan.id}.jsonl`, "x");
    // Smaller than the listing, so that it takes several rounds
    expect(await cleanUpExports(storage, 2)).toBe(5);
    expect([...files.keys()].sort()).toEqual(
      [
        exportKey(kept),
        exportKey(running),
        "exports/readme.txt",
        `uploads/a/b/${orphan.id}.jsonl`,
      ].sort(),
    );
    expect((await exportRow(stuck.id)).status).toBe("failed");
    expect((await exportRow(running.id)).status).toBe("running");
    expect(await exportRow(old.id)).toBeUndefined();
    await failExport(running.id);
  });

  test("of an empty workspace are empty files", async () => {
    const { files, storage } = fakeStorage();
    const job = await addExport({}, empty);
    await runExport(job.id, storage);
    expect(files.get(exportKey(job))).toBe("");
    expect(await exportRow(job.id)).toMatchObject({
      status: "completed",
      memoryCount: 0,
      sizeBytes: 0,
    });
  });
});

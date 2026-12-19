import {
  afterAll,
  beforeAll,
  describe,
  expect,
  type Mock,
  spyOn,
  test,
} from "bun:test";
import type { ChunkingJobData } from "@whimsync/core";
import { db, schema } from "@whimsync/db";
import { asc, eq } from "drizzle-orm";
import { redisConnection } from "../config/redis";
import { app } from "../index";
import { chunkingQueue } from "../lib/queue";
import { tenantService } from "../services/tenantService";
import { userService } from "../services/userService";
import { cleanupStaleTestRows, cleanupUsersAndOrgs } from "./testUtils";

const testClerkId = `memory-test-user-${crypto.randomUUID()}`;
const memberClerkId = `memory-member-user-${crypto.randomUUID()}`;
let personalOrgId: string;
// Jobs are captured instead of reaching Redis, where a dev worker may run
let enqueue: Mock<typeof chunkingQueue.add>;
const lastJob = () => enqueue.mock.calls.at(-1)?.[1] as ChunkingJobData;

// biome-ignore lint/suspicious/noExplicitAny: Test JSON payload inspection
type Json = any;

function postMemory(body: Record<string, unknown>, userId = testClerkId) {
  return app.request("/v1/memories", {
    method: "POST",
    headers: {
      "x-test-clerk-user-id": userId,
      "x-tenant-id": personalOrgId,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

describe("Memory Ingestion Routes (`POST /v1/memories`)", () => {
  beforeAll(async () => {
    await cleanupStaleTestRows();
    await cleanupUsersAndOrgs([testClerkId, memberClerkId]);

    // Provision user and retrieve personal org for strict header testing
    await userService.findOrProvisionUser({
      id: testClerkId,
      email: `memory-${testClerkId}@whimsync.test`,
      name: "Memory Test User",
    });
    const orgs = await tenantService.getUserOrgs(testClerkId);
    personalOrgId = orgs[0].id;
    // biome-ignore lint/suspicious/noExplicitAny: queue stub returns no job
    enqueue = spyOn(chunkingQueue, "add").mockResolvedValue(undefined as any);
  });

  afterAll(async () => {
    await cleanupUsersAndOrgs([testClerkId, memberClerkId]);
    enqueue.mockRestore();
    await redisConnection.quit();
  });

  test("POST /v1/memories without auth token/header should return 401 Unauthorized", async () => {
    const res = await app.request("/v1/memories", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: "Test memory" }),
    });
    expect(res.status).toBe(401);
  });

  test("POST /v1/memories without x-tenant-id header should return 400 Validation Error", async () => {
    const res = await app.request("/v1/memories", {
      method: "POST",
      headers: {
        "x-test-clerk-user-id": testClerkId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: "Valid memory text" }),
    });
    expect(res.status).toBe(400);
    // biome-ignore lint/suspicious/noExplicitAny: Test JSON payload inspection
    const json = (await res.json()) as any;
    expect(json.success).toBe(false);
    expect(json.error.code).toBe("VALIDATION_ERROR");
    expect(json.error.message).toContain("x-tenant-id");
  });

  test("POST /v1/memories with empty text should return 400 Validation Error", async () => {
    const res = await app.request("/v1/memories", {
      method: "POST",
      headers: {
        "x-test-clerk-user-id": testClerkId,
        "x-tenant-id": personalOrgId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: "" }),
    });
    expect(res.status).toBe(400);
    // biome-ignore lint/suspicious/noExplicitAny: Test JSON payload inspection
    const json = (await res.json()) as any;
    expect(json.success).toBe(false);
    expect(json.error.code).toBe("VALIDATION_ERROR");
  });

  test("POST /v1/memories with a non-UUID x-tenant-id should return 400", async () => {
    const res = await app.request("/v1/memories", {
      method: "POST",
      headers: {
        "x-test-clerk-user-id": testClerkId,
        "x-tenant-id": "not-a-uuid",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: "Valid memory text" }),
    });
    expect(res.status).toBe(400);
    const json = (await res.json()) as Json;
    expect(json.error.code).toBe("VALIDATION_ERROR");
    expect(json.error.message).toContain("x-tenant-id");
  });

  test("POST /v1/memories with whitespace-only text should return 400", async () => {
    const res = await postMemory({ text: "  \n\t " });
    expect(res.status).toBe(400);
    const json = (await res.json()) as Json;
    expect(json.error.code).toBe("VALIDATION_ERROR");
  });

  test("POST /v1/memories with a malformed or empty workspace slug should return 400, not 404 or the default workspace", async () => {
    for (const workspace of ["", "Not A Slug", 42]) {
      const res = await postMemory({ text: "Hello.", workspace });
      expect(res.status).toBe(400);
      const json = (await res.json()) as Json;
      expect(json.error.code).toBe("VALIDATION_ERROR");
    }
  });

  test("POST /v1/memories with valid payload should create a source, ingestion and chunk, enqueue indexing, and return 202 Accepted", async () => {
    const textContent =
      "We decided to migrate our background worker to Bun and BullMQ.";
    const res = await postMemory({
      text: textContent,
      workspace: "default",
      metadata: { project: "whimsync" },
    });

    expect(res.status).toBe(202);
    const json = (await res.json()) as Json;
    expect(json.success).toBe(true);
    expect(json.message).toBe("Chunk ingested and queued for indexing");
    expect(json.data.status).toBe("accepted");
    expect(typeof json.data.chunkId).toBe("string");

    const [chunk] = await db
      .select()
      .from(schema.chunks)
      .where(eq(schema.chunks.id, json.data.chunkId));
    expect(chunk.rawText).toBe(textContent);
    expect(chunk.orgId).toBe(personalOrgId);
    expect(chunk.sourceId).toBe(json.data.sourceId);
    const [span] = await db
      .select()
      .from(schema.ingestionChunks)
      .where(eq(schema.ingestionChunks.chunkId, json.data.chunkId));
    expect(span.ingestionId).toBe(json.data.ingestionId);
    expect(span.chunkEndOffset).toBe(textContent.length);
    expect(chunk.chunkEndOffset).toBe(textContent.length);

    const [ingestion] = await db
      .select()
      .from(schema.ingestions)
      .where(eq(schema.ingestions.id, json.data.ingestionId));
    expect(ingestion.operation).toBe("create");
    expect(ingestion.status).toBe("indexing");
    expect(ingestion.createdByUserId).toBe(testClerkId);
    expect(ingestion.taskType).toBe("memory");
    expect(ingestion.dreaming).toBe("dynamic");
    // Not claimable by consolidation until the chunker indexes it
    expect(span.dreamStatus).toBe("skipped");
    expect(lastJob()).toMatchObject({
      ingestionId: json.data.ingestionId,
      sourceType: "inline_text",
      preChunked: true,
    });

    const [source] = await db
      .select()
      .from(schema.sources)
      .where(eq(schema.sources.id, json.data.sourceId));
    expect(source.metadata).toEqual({ project: "whimsync" });
    expect(source.workspaceId).toBe(chunk.workspaceId);
  });

  test("POST /v1/memories persists taskType and dreaming on the ingestion", async () => {
    const res = await postMemory({
      text: "Index this for search only.",
      taskType: "only_rag",
      dreaming: "instant",
    });
    expect(res.status).toBe(202);
    const json = (await res.json()) as Json;

    const [ingestion] = await db
      .select()
      .from(schema.ingestions)
      .where(eq(schema.ingestions.id, json.data.ingestionId));
    expect(ingestion.taskType).toBe("only_rag");
    expect(ingestion.dreaming).toBe("instant");
  });

  test("POST /v1/memories sends long text to the chunker with its settings", async () => {
    const res = await postMemory({
      text: "Long text. ".repeat(400),
      dreaming: "instant",
    });
    expect(res.status).toBe(202);
    const json = (await res.json()) as Json;
    expect(json.data.chunkId).toBeUndefined();
    expect(lastJob()).toMatchObject({
      ingestionId: json.data.ingestionId,
      fileExtension: ".txt",
    });
    expect(lastJob().preChunked).toBeUndefined();

    const [ingestion] = await db
      .select()
      .from(schema.ingestions)
      .where(eq(schema.ingestions.id, json.data.ingestionId));
    expect(ingestion.dreaming).toBe("instant");
    expect(ingestion.taskType).toBe("memory");
  });

  test("POST /v1/memories with an unknown taskType or dreaming mode should return 400", async () => {
    for (const body of [
      { text: "x", taskType: "summarize" },
      { text: "x", dreaming: "later" },
    ]) {
      const res = await postMemory(body);
      expect(res.status).toBe(400);
      const json = (await res.json()) as Json;
      expect(json.error.code).toBe("VALIDATION_ERROR");
    }
  });

  test("POST /v1/memories with a customId should append later text to the same source", async () => {
    const customId = `chat_session_${crypto.randomUUID()}`;
    const first = (await (
      await postMemory({ text: "First turn of the chat.", customId })
    ).json()) as Json;
    const second = (await (
      await postMemory({ text: "Second turn of the chat.", customId })
    ).json()) as Json;

    expect(second.data.sourceId).toBe(first.data.sourceId);

    const appended = await db
      .select({ chunkIndex: schema.chunks.chunkIndex })
      .from(schema.chunks)
      .where(eq(schema.chunks.sourceId, first.data.sourceId))
      .orderBy(asc(schema.chunks.chunkIndex));
    expect(appended.map((c) => c.chunkIndex)).toEqual([0, 1]);

    const runs = await db
      .select()
      .from(schema.ingestions)
      .where(eq(schema.ingestions.sourceId, first.data.sourceId))
      .orderBy(asc(schema.ingestions.createdAt));
    expect(runs.map((r) => r.operation)).toEqual(["create", "append"]);
  });

  test("POST /v1/memories with mode=replace should drop the source's earlier ingestions", async () => {
    const customId = `doc_${crypto.randomUUID()}`;
    const first = (await (
      await postMemory({ text: "Original document text.", customId })
    ).json()) as Json;
    const replaced = (await (
      await postMemory({
        text: "Rewritten document text.",
        customId,
        mode: "replace",
      })
    ).json()) as Json;

    expect(replaced.data.sourceId).toBe(first.data.sourceId);

    const runs = await db
      .select()
      .from(schema.ingestions)
      .where(eq(schema.ingestions.sourceId, first.data.sourceId));
    expect(runs.length).toBe(1);
    expect(runs[0].operation).toBe("replace");

    const oldChunks = await db
      .select()
      .from(schema.chunks)
      .where(eq(schema.chunks.id, first.data.chunkId));
    expect(oldChunks.length).toBe(0);
  });

  test("POST /v1/memories with both sourceId and customId should return 400", async () => {
    const res = await postMemory({
      text: "Ambiguous target.",
      sourceId: crypto.randomUUID(),
      customId: "chat_session_1",
    });
    expect(res.status).toBe(400);
  });

  test("POST /v1/memories with an unknown sourceId should return 404", async () => {
    const res = await postMemory({
      text: "Append to nothing.",
      sourceId: crypto.randomUUID(),
    });
    expect(res.status).toBe(404);
  });

  test("POST /v1/memories to an unknown workspace should return 404", async () => {
    const res = await postMemory({ text: "Hello.", workspace: "missing" });
    expect(res.status).toBe(404);
    const json = (await res.json()) as Json;
    expect(json.error.code).toBe("NOT_FOUND");
  });

  test("POST /v1/memories by a member with only a viewer grant should return 403", async () => {
    await userService.findOrProvisionUser({
      id: memberClerkId,
      email: `member-${memberClerkId}@whimsync.test`,
      name: "Memory Member",
    });
    const workspace = await tenantService.resolveWorkspace(personalOrgId);
    if (!workspace) throw new Error("default workspace missing");

    await db.insert(schema.orgMemberships).values({
      orgId: personalOrgId,
      userId: memberClerkId,
      role: "member",
    });
    await db.insert(schema.workspacePermissions).values({
      workspaceId: workspace.id,
      orgId: personalOrgId,
      userId: memberClerkId,
      role: "viewer",
    });

    const res = await postMemory({ text: "Viewer write." }, memberClerkId);
    expect(res.status).toBe(403);
  });
});

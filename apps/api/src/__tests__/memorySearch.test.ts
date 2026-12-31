import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  type Mock,
  spyOn,
  test,
} from "bun:test";
import * as embeddingService from "@whimsync/ai/embeddingService";
import { db, schema } from "@whimsync/db";
import { app } from "../index";
import { orgService } from "../services/orgService";
import { userService } from "../services/userService";
import { cleanupStaleTestRows, cleanupUsersAndOrgs } from "./testUtils";

const ownerId = `memory-test-user-${crypto.randomUUID()}`;
const memberId = `memory-member-user-${crypto.randomUUID()}`;
const vector = new Array<number>(768).fill(0.1);
let orgId: string;
let sourceId: string;
let secondSourceId: string;
let otherSourceId: string;
let embed: Mock<typeof embeddingService.generateTextEmbedding>;

// biome-ignore lint/suspicious/noExplicitAny: Test JSON payload inspection
type Json = any;

async function search(
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
  urlQuery = "",
) {
  const res = await app.request(`/v1/memories/search${urlQuery}`, {
    method: "POST",
    headers: {
      "x-test-clerk-user-id": ownerId,
      "x-org-id": orgId,
      "Content-Type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Json };
}
const valid = { query: "zebra", workspace: "default" };

/** A source holding one claim and one chunk that both say `text`. */
async function seedSource(workspaceId: string, text: string) {
  const scope = { orgId, workspaceId };
  const metadata = { team: text };
  const [source] = await db
    .insert(schema.sources)
    .values({ ...scope, metadata, title: text })
    .returning();
  const row = { ...scope, sourceId: source.id, embedding: vector };
  await db.insert(schema.memoryClaims).values([
    { ...row, content: text, kind: "fact", status: "active", metadata },
    { ...row, content: text, kind: "fact", status: "pending_review", metadata },
  ]);
  await db.insert(schema.chunks).values({
    ...row,
    chunkIndex: 0,
    chunkEndOffset: text.length,
    rawText: text,
    status: "completed",
  });
  return source.id;
}

beforeAll(async () => {
  await cleanupStaleTestRows();
  for (const id of [ownerId, memberId]) {
    await userService.findOrProvisionUser({
      id,
      email: `${id}@whimsync.test`,
      name: "Search Test User",
    });
  }
  orgId = (await orgService.getUserOrgs(ownerId))[0].id;
  await db
    .insert(schema.orgMemberships)
    .values({ orgId, userId: memberId, role: "member" });
  const main = await orgService.resolveWorkspace(orgId, undefined);
  const [other] = await db
    .insert(schema.workspaces)
    .values({ orgId, slug: "other", name: "Other" })
    .returning();
  if (!main) throw new Error("No default workspace");
  valid.workspace = main.slug;
  sourceId = await seedSource(main.id, "zebra main");
  secondSourceId = await seedSource(main.id, "zebra second");
  otherSourceId = await seedSource(other.id, "zebra other");
  embed = spyOn(embeddingService, "generateTextEmbedding");
});

beforeEach(() => {
  embed.mockReset();
  embed.mockResolvedValue(vector);
});

afterAll(async () => {
  embed.mockRestore();
  await cleanupUsersAndOrgs([ownerId, memberId]);
});

describe("Memory search (`POST /v1/memories/search`)", () => {
  test("reports claim lifetime only on explicit history requests", async () => {
    const res = await search({
      ...valid,
      sourceIds: [sourceId],
      filters: { includeExpired: true },
    });
    expect(res.status).toBe(200);
    expect(res.json.data.results).toHaveLength(2);
    expect(
      res.json.data.results.find((r: Json) => r.type === "claim").temporal,
    ).toEqual({ status: "active", forgetAfter: null });
    expect(
      res.json.data.results.find((r: Json) => r.type === "chunk").temporal,
    ).toBeUndefined();
    expect(
      (await search({ ...valid, filters: { includeExpired: "true" } })).status,
    ).toBe(400);
  });
  test("returns ranked claims and chunks of the workspace only", async () => {
    const { status, json } = await search(valid);
    expect(status).toBe(200);
    expect(json).toMatchObject({
      success: true,
      message: "Search completed",
      data: { degraded: false },
    });
    const { results } = json.data;
    expect(results).toHaveLength(4);
    expect(results.map((r: Json) => r.type).sort()).toEqual([
      "chunk",
      "chunk",
      "claim",
      "claim",
    ]);
    for (const result of results) {
      expect(Object.keys(result).sort()).toEqual(
        [
          "content",
          "createdAt",
          "hasOutdatedFacts",
          "id",
          "metadata",
          "occurredAt",
          "score",
          "similarity",
          "sourceId",
          "sourceTitle",
          "type",
        ].sort(),
      );
      expect([sourceId, secondSourceId]).toContain(result.sourceId);
      expect(result.similarity).toBeCloseTo(1, 4);
    }
  });

  test("applies limit, sourceIds and metadata filters", async () => {
    const count = async (extra: Record<string, unknown>) =>
      (await search({ ...valid, ...extra })).json.data.results.length;
    expect(await count({ limit: 1 })).toBe(1);
    expect(await count({ sourceIds: [sourceId] })).toBe(2);
    expect(await count({ sourceIds: [sourceId, sourceId] })).toBe(2);
    expect(await count({ sourceIds: [sourceId, secondSourceId] })).toBe(4);
    expect(await count({ filters: { metadata: { team: "zebra main" } } })).toBe(
      2,
    );
    expect(await count({ filters: { metadata: { team: "none" } } })).toBe(0);
  });

  test("rejects invalid bodies with 400 and never uses the default workspace", async () => {
    for (const body of [
      { query: "zebra" },
      { workspace: valid.workspace },
      { ...valid, query: "   " },
      { ...valid, query: "x".repeat(2001) },
      { ...valid, query: "nul\0" },
      { ...valid, workspace: "Not A Slug" },
      { ...valid, sourceIds: [] },
      { ...valid, sourceIds: ["not-a-uuid"] },
      {
        ...valid,
        sourceIds: Array.from({ length: 51 }, () => crypto.randomUUID()),
      },
      { ...valid, limit: 0 },
      { ...valid, limit: 51 },
      { ...valid, ranking: "invalid" },
      { ...valid, relatedLimit: 11 },
      { ...valid, limit: 2, allocation: { claims: 1, chunks: 2 } },
      { ...valid, filters: { metdata: {} } },
    ]) {
      const { status, json } = await search(body);
      expect(status).toBe(400);
      expect(json.error.code).toBe("VALIDATION_ERROR");
    }
    expect((await search(valid, { "x-org-id": "nope" })).status).toBe(400);
    expect(embed).not.toHaveBeenCalled();
  });

  test("checks identity and workspace access", async () => {
    const anonymous = await app.request("/v1/memories/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-org-id": orgId },
      body: JSON.stringify(valid),
    });
    expect(anonymous.status).toBe(401);
    const member = { "x-test-clerk-user-id": memberId };
    expect((await search(valid, member)).status).toBe(403);
  });

  test("validates the body before checking workspace access", async () => {
    // This member cannot read the default workspace
    const member = { "x-test-clerk-user-id": memberId };
    expect((await search({ query: "zebra" }, member)).status).toBe(400);
    const text = { ...member, "Content-Type": "text/plain" };
    expect((await search(valid, text)).status).toBe(415);
  });

  test("ignores a workspace in the URL", async () => {
    const { status, json } = await search(valid, {}, "?workspace=other");
    expect(status).toBe(200);
    expect(json.data.results).toHaveLength(4);
    for (const result of json.data.results) {
      expect([sourceId, secondSourceId]).toContain(result.sourceId);
    }
    const missing = await search({ query: "zebra" }, {}, "?workspace=other");
    expect(missing.status).toBe(400);
  });

  test("404s for an unknown workspace or a source outside the workspace", async () => {
    expect((await search({ ...valid, workspace: "missing" })).status).toBe(404);
    for (const ids of [
      [crypto.randomUUID()],
      [otherSourceId],
      [sourceId, otherSourceId],
    ]) {
      expect((await search({ ...valid, sourceIds: ids })).status).toBe(404);
    }
  });

  test("rejects oversized and non-JSON bodies", async () => {
    const large = await search({ ...valid, pad: "x".repeat(1024 * 1024) });
    expect(large.status).toBe(413);
    const text = await search(valid, { "Content-Type": "text/plain" });
    expect(text.status).toBe(415);
  });

  test("degrades to keywords when embedding fails, and 503s without any", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      embed.mockRejectedValue(new Error("timeout"));
      const { status, json } = await search(valid);
      expect(status).toBe(200);
      expect(json.data.degraded).toBe(true);
      expect(json.data.results).toHaveLength(4);
      expect(json.data.results[0].similarity).toBeNull();

      const none = await search({ ...valid, query: "?!" });
      expect(none.status).toBe(503);
      expect(none.json.error.code).toBe("SERVICE_UNAVAILABLE");
    } finally {
      log.mockRestore();
    }
  });
});

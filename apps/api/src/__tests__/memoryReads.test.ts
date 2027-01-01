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
import { db, eq, inArray, schema, sql } from "@whimsync/db";
import { app } from "../index";
import { orgService } from "../services/orgService";
import { userService } from "../services/userService";
import { cleanupStaleTestRows, cleanupUsersAndOrgs } from "./testUtils";

const ownerId = `memory-test-user-${crypto.randomUUID()}`;
const memberId = `memory-member-user-${crypto.randomUUID()}`;
const HOUR = 3_600_000;
let scope: { orgId: string; workspaceId: string };
let otherScope: typeof scope;
let slug: string;

// biome-ignore lint/suspicious/noExplicitAny: Test JSON payload inspection
type Json = any;

async function get(
  path: string,
  query: Record<string, string> = {},
  headers: Record<string, string> = {},
) {
  const params = new URLSearchParams({ workspace: slug, ...query });
  const res = await app.request(`/v1${path}?${params}`, {
    headers: {
      "x-test-clerk-user-id": ownerId,
      "x-org-id": scope.orgId,
      ...headers,
    },
  });
  return { status: res.status, json: (await res.json()) as Json };
}

async function addSource(
  values: Partial<typeof schema.sources.$inferInsert> = {},
  target = scope,
) {
  const [row] = await db
    .insert(schema.sources)
    .values({ ...target, title: "Notes", ...values })
    .returning();
  return row;
}

async function addClaim(
  sourceId: string,
  values: Partial<typeof schema.memoryClaims.$inferInsert> = {},
  target = scope,
) {
  const [row] = await db
    .insert(schema.memoryClaims)
    .values({
      ...target,
      sourceId,
      content: "A fact",
      kind: "fact",
      status: "active",
      ...values,
    })
    .returning();
  return row;
}

async function addChunk(sourceId: string, chunkIndex: number, rawText: string) {
  const [row] = await db
    .insert(schema.chunks)
    .values({
      ...scope,
      sourceId,
      chunkIndex,
      rawText,
      chunkEndOffset: rawText.length,
      status: "completed",
    })
    .returning();
  return row;
}

async function addIngestion(
  sourceId: string,
  values: Partial<typeof schema.ingestions.$inferInsert> = {},
  target = scope,
) {
  const [row] = await db
    .insert(schema.ingestions)
    .values({
      ...target,
      sourceId,
      sourceType: "inline_text",
      rawText: "secret raw text",
      ...values,
    })
    .returning();
  return row;
}

/** Follows `nextCursor` to the end and returns the ids of every page. */
async function readPages(
  path: string,
  key: string,
  query: Record<string, string>,
  afterFirstPage?: () => Promise<unknown>,
) {
  const pages: string[][] = [];
  let cursor: string | null = null;
  do {
    const { status, json }: { status: number; json: Json } = await get(path, {
      ...query,
      ...(cursor ? { cursor } : {}),
    });
    expect(status).toBe(200);
    pages.push(json.data[key].map((row: Json) => row.id));
    cursor = json.data.nextCursor;
    if (pages.length === 1) await afterFirstPage?.();
  } while (cursor && pages.length < 20);
  return pages;
}

beforeAll(async () => {
  await cleanupStaleTestRows();
  for (const id of [ownerId, memberId]) {
    await userService.findOrProvisionUser({
      id,
      email: `${id}@whimsync.test`,
      name: "Read Test User",
    });
  }
  const orgId = (await orgService.getUserOrgs(ownerId))[0].id;
  await db
    .insert(schema.orgMemberships)
    .values({ orgId, userId: memberId, role: "member" });
  const main = await orgService.resolveWorkspace(orgId, undefined);
  if (!main) throw new Error("No default workspace");
  const [other] = await db
    .insert(schema.workspaces)
    .values({ orgId, slug: "other", name: "Other" })
    .returning();
  slug = main.slug;
  scope = { orgId, workspaceId: main.id };
  otherScope = { orgId, workspaceId: other.id };
});

afterAll(() => cleanupUsersAndOrgs([ownerId, memberId]));

describe("Access rules shared by the read endpoints", () => {
  const id = crypto.randomUUID();
  const paths = [
    "/memories",
    `/memories/${id}`,
    `/memories/${id}/evidence`,
    `/memories/${id}/history`,
    "/sources",
    "/entities",
    `/entities/${id}`,
    `/sources/${id}`,
    `/sources/${id}/chunks`,
    `/sources/${id}/impact`,
    `/ingestions/${id}`,
    `/ingestions/${id}/explain`,
  ];

  for (const path of paths) {
    test(`GET ${path.replace(id, ":id")}`, async () => {
      expect((await get(path, {}, { "x-test-clerk-user-id": "" })).status).toBe(
        401,
      );
      const member = { "x-test-clerk-user-id": memberId };
      expect((await get(path, {}, member)).status).toBe(403);
      expect((await get(path, { workspace: "missing" })).status).toBe(404);
      expect((await get(path, { workspace: "" })).status).toBe(400);
      expect((await get(path, {}, { "x-org-id": "nope" })).status).toBe(400);

      // A missing workspace never means the default one
      const bare = await app.request(`/v1${path}`, {
        headers: { "x-test-clerk-user-id": ownerId, "x-org-id": scope.orgId },
      });
      expect(bare.status).toBe(400);

      if (path.includes(id)) {
        expect((await get(path)).status).toBe(404);
        expect((await get(path.replace(id, "nope"))).status).toBe(400);
      }
    });
  }

  test("lets a viewer read", async () => {
    await db.insert(schema.workspacePermissions).values({
      ...otherScope,
      userId: memberId,
      role: "viewer",
    });
    const viewer = { "x-test-clerk-user-id": memberId };
    const res = await get("/memories", { workspace: "other" }, viewer);
    expect(res.status).toBe(200);
  });

  test("404s for rows of another workspace", async () => {
    const source = await addSource({}, otherScope);
    const claim = await addClaim(source.id, {}, otherScope);
    const ingestion = await addIngestion(source.id, {}, otherScope);
    for (const path of [
      `/memories/${claim.id}`,
      `/memories/${claim.id}/evidence`,
      `/memories/${claim.id}/history`,
      `/sources/${source.id}`,
      `/sources/${source.id}/chunks`,
      `/sources/${source.id}/impact`,
      `/ingestions/${ingestion.id}`,
      `/ingestions/${ingestion.id}/explain`,
    ]) {
      expect((await get(path)).status).toBe(404);
      expect((await get(path, { workspace: "other" })).status).toBe(200);
    }
  });
});

describe("GET /v1/memories/:id", () => {
  test("returns the memory without its embedding", async () => {
    const source = await addSource();
    const claim = await addClaim(source.id, {
      embedding: new Array<number>(768).fill(0.1),
      categories: ["work"],
    });
    const { status, json } = await get(`/memories/${claim.id}`);
    expect(status).toBe(200);
    expect(json.data).toEqual({
      id: claim.id,
      sourceId: source.id,
      sourceTitle: "Notes",
      content: "A fact",
      kind: "fact",
      status: "active",
      retractionReason: null,
      confidence: 1,
      categories: ["work"],
      isUserCorrection: false,
      metadata: {},
      occurredAt: null,
      forgetAfter: null,
      recordedAt: claim.recordedAt.toISOString(),
      updatedAt: claim.updatedAt.toISOString(),
    });
  });

  test("returns retired memories, but never pending ones", async () => {
    const { id: sourceId } = await addSource();
    for (const status of ["superseded", "retracted", "expired"] as const) {
      const claim = await addClaim(sourceId, {
        status,
        retractionReason: status === "retracted" ? "Wrong" : null,
      });
      const { json } = await get(`/memories/${claim.id}`);
      expect(json.data.status).toBe(status);
      expect(json.data.retractionReason).toBe(
        status === "retracted" ? "Wrong" : null,
      );
    }
    const pending = await addClaim(sourceId, { status: "pending_review" });
    expect((await get(`/memories/${pending.id}`)).status).toBe(404);
    expect((await get(`/memories/${pending.id}/evidence`)).status).toBe(404);
  });

  test("reports an active memory past forgetAfter as expired", async () => {
    const { id: sourceId } = await addSource();
    const past = await addClaim(sourceId, {
      forgetAfter: new Date(Date.now() - HOUR),
    });
    const future = await addClaim(sourceId, {
      forgetAfter: new Date(Date.now() + HOUR),
    });
    expect((await get(`/memories/${past.id}`)).json.data.status).toBe(
      "expired",
    );
    expect((await get(`/memories/${future.id}`)).json.data.status).toBe(
      "active",
    );
  });
});

describe("GET /v1/memories/:id/evidence", () => {
  test("returns quotes in reading order, with the source of each chunk", async () => {
    const older = await addSource({ title: "Older" });
    const source = await addSource({ title: "Newer" });
    const claim = await addClaim(source.id);
    const oldChunk = await addChunk(older.id, 0, "Ada lives in Rome.");
    const first = await addChunk(source.id, 0, "Hello. Ada moved.");
    const second = await addChunk(source.id, 1, "To Oslo.");
    const quote = (chunk: typeof first, excerpt: string) => ({
      claimId: claim.id,
      chunkId: chunk.id,
      excerpt,
      startOffset: chunk.rawText.indexOf(excerpt),
      endOffset: chunk.rawText.indexOf(excerpt) + excerpt.length,
    });
    const bboxes = [{ page: 1, l: 0, t: 0, r: 5, b: 5 }];
    await db.insert(schema.evidence).values([
      quote(second, "To Oslo."),
      { ...quote(first, "Ada moved."), bboxes },
      quote(oldChunk, "Ada"),
      {
        claimId: claim.id,
        chunkId: second.id,
        excerpt: "Oslo",
        startOffset: null,
        endOffset: null,
      },
    ]);

    const { status, json } = await get(`/memories/${claim.id}/evidence`);
    expect(status).toBe(200);
    const { evidence } = json.data;
    expect(evidence).toHaveLength(4);
    const own = evidence.filter((e: Json) => e.sourceId === source.id);
    expect(own.map((e: Json) => e.excerpt)).toEqual([
      "Ada moved.",
      "To Oslo.",
      "Oslo",
    ]);
    expect(own[0]).toMatchObject({ sourceTitle: "Newer", bboxes });
    expect(first.rawText.slice(own[0].startOffset, own[0].endOffset)).toBe(
      "Ada moved.",
    );
    expect(own[2]).toMatchObject({
      startOffset: null,
      endOffset: null,
      bboxes: null,
    });
    // Kept from a memory of another source that this one replaced
    expect(evidence.find((e: Json) => e.sourceId === older.id)).toMatchObject({
      sourceTitle: "Older",
      excerpt: "Ada",
    });
  });

  test("returns an empty list for a memory without quotes", async () => {
    const claim = await addClaim((await addSource()).id);
    const { status, json } = await get(`/memories/${claim.id}/evidence`);
    expect(status).toBe(200);
    expect(json.data).toEqual({ evidence: [] });
  });
});

describe("GET /v1/memories", () => {
  test("filters by status, and lists due memories as expired", async () => {
    const { id: sourceId } = await addSource();
    const ids: Record<string, string> = {};
    for (const status of [
      "active",
      "superseded",
      "retracted",
      "expired",
      "pending_review",
    ] as const) {
      ids[status] = (await addClaim(sourceId, { status })).id;
    }
    ids.due = (
      await addClaim(sourceId, { forgetAfter: new Date(Date.now() - HOUR) })
    ).id;
    const list = async (query: Record<string, string>) => {
      const { json } = await get("/memories", { sourceId, ...query });
      return json.data.memories.map((m: Json) => m.id).sort();
    };
    expect(await list({})).toEqual([ids.active]);
    expect(await list({ status: "superseded" })).toEqual([ids.superseded]);
    expect(await list({ status: "retracted" })).toEqual([ids.retracted]);
    expect(await list({ status: "expired" })).toEqual(
      [ids.expired, ids.due].sort(),
    );
  });

  test("filters by kind, source and metadata", async () => {
    const { id: sourceId } = await addSource();
    const goal = await addClaim(sourceId, {
      kind: "goal",
      metadata: { team: "a", tags: ["x", "y"] },
    });
    await addClaim(sourceId, { metadata: { team: "b" } });
    await addClaim((await addSource()).id, { kind: "goal" });
    const list = async (query: Record<string, string>) =>
      (await get("/memories", { sourceId, ...query })).json.data.memories.map(
        (m: Json) => m.id,
      );
    expect(await list({})).toHaveLength(2);
    expect(await list({ kind: "goal" })).toEqual([goal.id]);
    expect(await list({ metadata: '{"team":"a"}' })).toEqual([goal.id]);
    expect(await list({ metadata: '{"tags":["x","y"]}' })).toEqual([goal.id]);
    // Whole values must match, as in search
    expect(await list({ metadata: '{"tags":["x"]}' })).toEqual([]);
    expect(await list({ sourceId: crypto.randomUUID() })).toEqual([]);
  });

  test("uses the same item shape as the single memory", async () => {
    const { id: sourceId } = await addSource();
    const claim = await addClaim(sourceId);
    const { json } = await get("/memories", { sourceId });
    const one = await get(`/memories/${claim.id}`);
    expect(json.data).toEqual({ memories: [one.json.data], nextCursor: null });
  });

  test("pages without gaps or repeats while memories are added", async () => {
    const { id: sourceId } = await addSource();
    // Same millisecond, and partly the same microsecond
    const expected: string[] = [];
    for (const micros of ["000001", "000002", "000002", "000002", "000900"]) {
      const { id } = await addClaim(sourceId);
      await db
        .update(schema.memoryClaims)
        .set({
          recordedAt: sql`${`2026-01-01T00:00:00.${micros}Z`}::timestamptz`,
        })
        .where(eq(schema.memoryClaims.id, id));
      expected.push(id);
    }
    const pages = await readPages(
      "/memories",
      "memories",
      { sourceId, limit: "2" },
      () => addClaim(sourceId),
    );
    expect(pages.map((page) => page.length)).toEqual([2, 2, 1]);
    const [oldest, ...rest] = expected;
    const newest = rest.pop();
    expect(pages.flat()).toEqual([
      newest as string,
      ...rest.sort().reverse(),
      oldest,
    ]);
  });

  test("rejects invalid queries", async () => {
    const encode = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    const id = crypto.randomUUID();
    for (const query of [
      { status: "pending_review" },
      { kind: "opinion" },
      { sourceId: "nope" },
      { limit: "0" },
      { limit: "101" },
      { limit: "" },
      { limit: "1.5" },
      { metadata: "nope" },
      { metadata: "[]" },
      { metadata: '{"a":"\\u0000"}' },
      { statsu: "active" },
      { cursor: "nope" },
      { cursor: encode(["2026-02-31T00:00:00.000000Z", id]) },
      { cursor: encode(["0000-01-01T00:00:00.000000Z", id]) },
      { cursor: encode(["2026-01-01T00:00:00.000000Z", "nope"]) },
    ] as Record<string, string>[]) {
      const { status, json } = await get("/memories", query);
      expect([query, status]).toEqual([query, 400]);
      expect(json.error.code).toBe("VALIDATION_ERROR");
    }
  });
});

describe("GET /v1/sources", () => {
  test("returns one source with its summary, counts and latest ingestion", async () => {
    const source = await addSource({
      customId: "chat-1",
      summary: "About Ada",
      metadata: { team: "a" },
    });
    await addIngestion(source.id, {
      status: "completed",
      createdAt: new Date(Date.now() - HOUR),
    });
    const latest = await addIngestion(source.id, { status: "chunking" });
    await addChunk(source.id, 0, "Ada");
    await addClaim(source.id);
    await addClaim(source.id);
    await addClaim(source.id, { status: "superseded" });
    await addClaim(source.id, { forgetAfter: new Date(Date.now() - HOUR) });

    const { status, json } = await get(`/sources/${source.id}`);
    expect(status).toBe(200);
    expect(json.data).toEqual({
      id: source.id,
      customId: "chat-1",
      title: "Notes",
      summary: "About Ada",
      metadata: { team: "a" },
      taskType: "memory",
      lastIngestedAt: null,
      createdAt: source.createdAt.toISOString(),
      updatedAt: source.updatedAt.toISOString(),
      activeMemoryCount: 2,
      chunkCount: 1,
      latestIngestion: {
        id: latest.id,
        status: "chunking",
        dreamingStatus: "pending",
      },
    });

    const list = await get("/sources", { customId: "chat-1" });
    const { summary: _, ...item } = json.data;
    expect(list.json.data).toEqual({ sources: [item], nextCursor: null });
  });

  test("handles a source with nothing in it", async () => {
    const source = await addSource({ title: null });
    const { json } = await get(`/sources/${source.id}`);
    expect(json.data).toMatchObject({
      title: null,
      summary: null,
      activeMemoryCount: 0,
      chunkCount: 0,
      latestIngestion: null,
    });
  });

  test("filters and pages, last updated first", async () => {
    const metadata = { batch: crypto.randomUUID() };
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const { id } = await addSource({
        metadata,
        taskType: i === 0 ? "only_rag" : "memory",
        updatedAt: new Date(Date.UTC(2026, 0, 1 + i)),
      });
      ids.push(id);
    }
    const query = { metadata: JSON.stringify(metadata) };
    const pages = await readPages("/sources", "sources", {
      ...query,
      limit: "2",
    });
    expect(pages.map((page) => page.length)).toEqual([2, 2, 1]);
    expect(pages.flat()).toEqual([...ids].reverse());
    const rag = await get("/sources", { ...query, taskType: "only_rag" });
    expect(rag.json.data.sources.map((s: Json) => s.id)).toEqual([ids[0]]);
    expect((await get("/sources", { customid: "x" })).status).toBe(400);
  });
});

describe("DELETE /v1/sources/:id", () => {
  const remove = async (
    id: string,
    { workspace = slug, userId = ownerId } = {},
  ) => {
    const query = workspace ? `?workspace=${workspace}` : "";
    const res = await app.request(`/v1/sources/${id}${query}`, {
      method: "DELETE",
      headers: { "x-test-clerk-user-id": userId, "x-org-id": scope.orgId },
    });
    return { status: res.status, json: (await res.json()) as Json };
  };

  test("needs write access and the right workspace", async () => {
    const source = await addSource({}, otherScope);
    // This member is a viewer of the other workspace
    const denied = await remove(source.id, {
      workspace: "other",
      userId: memberId,
    });
    expect(denied.status).toBe(403);
    expect((await remove(source.id)).status).toBe(404);
    expect((await remove(source.id, { workspace: "" })).status).toBe(400);
    expect((await remove("nope")).status).toBe(400);
    const kept = await get(`/sources/${source.id}`, { workspace: "other" });
    expect(kept.status).toBe(200);
  });

  test("removes everything in the source, and a second delete is a 404", async () => {
    const source = await addSource();
    const claim = await addClaim(source.id);
    const chunk = await addChunk(source.id, 0, "Ada");
    const ingestion = await addIngestion(source.id, { status: "indexing" });
    await db
      .insert(schema.evidence)
      .values({ claimId: claim.id, chunkId: chunk.id, excerpt: "Ada" });

    const { status, json } = await remove(source.id);
    expect(status).toBe(200);
    expect(json.data).toEqual({ id: source.id });
    for (const path of [
      `/sources/${source.id}`,
      `/memories/${claim.id}`,
      `/ingestions/${ingestion.id}`,
    ]) {
      expect((await get(path)).status).toBe(404);
    }
    const chunks = await db
      .select()
      .from(schema.chunks)
      .where(eq(schema.chunks.sourceId, source.id));
    expect(chunks).toEqual([]);
    expect((await remove(source.id)).status).toBe(404);
  });

  test("keeps memories of other sources, without restoring replaced ones", async () => {
    const kept = await addSource();
    const doomed = await addSource();
    const replaced = await addClaim(kept.id, { status: "superseded" });
    const replacement = await addClaim(doomed.id);
    await db.insert(schema.memoryRelationships).values({
      ...scope,
      sourceClaimId: replacement.id,
      targetClaimId: replaced.id,
      relation: "UPDATES",
    });
    const quoting = await addClaim(kept.id);
    const ownChunk = await addChunk(kept.id, 0, "own text");
    const doomedChunk = await addChunk(doomed.id, 0, "doomed text");
    await db.insert(schema.evidence).values([
      { claimId: quoting.id, chunkId: ownChunk.id, excerpt: "own" },
      { claimId: quoting.id, chunkId: doomedChunk.id, excerpt: "doomed" },
    ]);

    expect((await remove(doomed.id)).status).toBe(200);
    const old = await get(`/memories/${replaced.id}`);
    expect(old.json.data.status).toBe("superseded");
    const { json } = await get(`/memories/${quoting.id}/evidence`);
    expect(json.data.evidence.map((e: Json) => e.excerpt)).toEqual(["own"]);
  });

  test("removes entities that no relationship names any more", async () => {
    const kept = await addSource();
    const doomed = await addSource();
    const names = ["only", "shared", "object", "unrelated"] as const;
    const rows = await db
      .insert(schema.entities)
      .values(
        names.map((name) => ({
          ...scope,
          canonicalName: name,
          normalizedName: `${name}-${doomed.id}`,
        })),
      )
      .returning();
    const [only, shared, object, unrelated] = rows.map((row) => row.id);
    const keptClaim = await addClaim(kept.id);
    const doomedClaim = await addClaim(doomed.id);
    const relation = (
      sourceClaimId: string,
      subjectEntityId: string,
      objectEntityId: string | null = null,
    ) => ({
      ...scope,
      sourceClaimId,
      subjectEntityId,
      objectEntityId,
      objectLiteral: objectEntityId ? null : "x",
      predicate: "knows",
    });
    await db
      .insert(schema.entityRelationships)
      .values([
        relation(doomedClaim.id, only, object),
        relation(doomedClaim.id, shared),
        relation(keptClaim.id, shared),
      ]);

    expect((await remove(doomed.id)).status).toBe(200);
    const left = await db
      .select({ id: schema.entities.id })
      .from(schema.entities)
      .where(
        inArray(
          schema.entities.id,
          rows.map((row) => row.id),
        ),
      );
    // An entity that never belonged to the source is not touched
    expect(left.map((row) => row.id).sort()).toEqual(
      [shared, unrelated].sort(),
    );
  });
});

describe("POST /v1/memories/:id/forget", () => {
  const forget = async (
    id: string,
    body: Record<string, unknown> = {},
    userId = ownerId,
  ) => {
    const res = await app.request(`/v1/memories/${id}/forget`, {
      method: "POST",
      headers: {
        "x-test-clerk-user-id": userId,
        "x-org-id": scope.orgId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ workspace: slug, ...body }),
    });
    return { status: res.status, json: (await res.json()) as Json };
  };

  test("retracts the memory, closes its edges and keeps quotes and history", async () => {
    const { id: sourceId } = await addSource();
    const claim = await addClaim(sourceId);
    const old = await addClaim(sourceId, { status: "superseded" });
    const rival = await addClaim(sourceId);
    const chunk = await addChunk(sourceId, 0, "Ada");
    await db
      .insert(schema.evidence)
      .values({ claimId: claim.id, chunkId: chunk.id, excerpt: "Ada" });
    const edge = { ...scope, sourceClaimId: claim.id };
    await db.insert(schema.memoryRelationships).values([
      { ...edge, targetClaimId: old.id, relation: "UPDATES" },
      { ...edge, targetClaimId: rival.id, relation: "CONTRADICTS" },
    ]);

    const { status, json } = await forget(claim.id, { reason: "Wrong" });
    expect(status).toBe(200);
    expect(json.data).toMatchObject({
      id: claim.id,
      status: "retracted",
      retractionReason: "Wrong",
    });
    const edges = await db
      .select()
      .from(schema.memoryRelationships)
      .where(eq(schema.memoryRelationships.sourceClaimId, claim.id));
    const open = edges.filter((e) => e.txExpiredAt === null);
    expect(open.map((e) => e.relation)).toEqual(["UPDATES"]);
    const quotes = await get(`/memories/${claim.id}/evidence`);
    expect(quotes.json.data.evidence).toHaveLength(1);
    const list = await get("/memories", { sourceId });
    expect(list.json.data.memories.map((m: Json) => m.id)).toEqual([rival.id]);

    // Again: the first reason and time stay
    const again = await forget(claim.id, { reason: "Other" });
    expect(again.status).toBe(200);
    expect(again.json.data).toEqual(json.data);
  });

  test("409s for memories that are no longer active", async () => {
    const { id: sourceId } = await addSource();
    for (const values of [
      { status: "superseded" },
      { status: "expired" },
      { forgetAfter: new Date(Date.now() - HOUR) },
    ] as const) {
      const claim = await addClaim(sourceId, values);
      const { status, json } = await forget(claim.id);
      expect(status).toBe(409);
      expect(json.error.code).toBe("CONFLICT");
    }
  });

  test("waits for a change in progress instead of overwriting it", async () => {
    const claim = await addClaim((await addSource()).id);
    let pending: ReturnType<typeof forget> | undefined;
    await db.transaction(async (tx) => {
      await tx
        .update(schema.memoryClaims)
        .set({ status: "superseded" })
        .where(eq(schema.memoryClaims.id, claim.id));
      pending = forget(claim.id);
      await Bun.sleep(200);
    });
    expect((await pending)?.status).toBe(409);
    const { json } = await get(`/memories/${claim.id}`);
    expect(json.data.status).toBe("superseded");
  });

  test("checks access, scope and the body", async () => {
    const source = await addSource({}, otherScope);
    const claim = await addClaim(source.id, {}, otherScope);
    const pending = await addClaim((await addSource()).id, {
      status: "pending_review",
    });
    const other = { workspace: "other" };
    // A viewer of the other workspace
    expect((await forget(claim.id, other, memberId)).status).toBe(403);
    expect((await forget(claim.id)).status).toBe(404);
    expect((await forget(pending.id)).status).toBe(404);
    expect((await forget("nope")).status).toBe(400);
    expect((await forget(claim.id, { workspace: undefined })).status).toBe(400);
    expect((await forget(claim.id, { reason: "x".repeat(501) })).status).toBe(
      400,
    );
    expect((await forget(claim.id, { raeson: "x" })).status).toBe(400);
    const { json } = await get(`/memories/${claim.id}`, other);
    expect(json.data.status).toBe("active");
  });
});

describe("PATCH /v1/memories/:id", () => {
  // Corrections are stored, so they are embedded as documents
  let embed: Mock<typeof embeddingService.generateTextEmbeddingsBatch>;
  const embedding = (value: number) =>
    // Not parallel for different values, so cosine distance tells them apart
    Array.from({ length: 768 }, (_, i) => (i === 0 ? value : 0.1));

  beforeAll(() => {
    embed = spyOn(embeddingService, "generateTextEmbeddingsBatch");
  });
  beforeEach(() => {
    embed.mockReset();
    embed.mockResolvedValue([embedding(0.5)]);
  });
  afterAll(() => {
    embed.mockRestore();
  });

  const correct = async (
    id: string,
    body: Record<string, unknown>,
    userId = ownerId,
    urlQuery = "",
  ) => {
    const res = await app.request(`/v1/memories/${id}${urlQuery}`, {
      method: "PATCH",
      headers: {
        "x-test-clerk-user-id": userId,
        "x-org-id": scope.orgId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ workspace: slug, ...body }),
    });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const statusOf = async (id: string) =>
    (await get(`/memories/${id}`)).json.data.status;

  test("adds a new version without the old quotes and edges", async () => {
    const { id: sourceId } = await addSource({ metadata: { team: "a" } });
    const old = await addClaim(sourceId, {
      content: "Quokkas live in Peru",
      categories: ["animals"],
      occurredAt: new Date("2026-01-01T00:00:00Z"),
      embedding: embedding(0.1),
    });
    const rival = await addClaim(sourceId, { content: "Unrelated" });
    const chunk = await addChunk(sourceId, 0, "Quokkas live in Peru");
    await db.insert(schema.evidence).values({
      claimId: old.id,
      chunkId: chunk.id,
      excerpt: "Quokkas live in Peru",
    });
    await db.insert(schema.memoryRelationships).values({
      ...scope,
      sourceClaimId: old.id,
      targetClaimId: rival.id,
      relation: "CONTRADICTS",
    });

    const { status, json } = await correct(old.id, {
      content: "Quokkas live in Australia",
      reason: "Wrong country",
    });
    expect(status).toBe(200);
    expect(embed).toHaveBeenCalledWith(["Quokkas live in Australia"], {
      abortSignal: expect.any(AbortSignal),
    });
    expect(json.data.id).not.toBe(old.id);
    expect(json.data).toMatchObject({
      sourceId,
      content: "Quokkas live in Australia",
      kind: "fact",
      status: "active",
      isUserCorrection: true,
      categories: ["animals"],
      metadata: { team: "a" },
      occurredAt: "2026-01-01T00:00:00.000Z",
    });
    expect(await statusOf(old.id)).toBe("superseded");

    const quotes = await get(`/memories/${json.data.id}/evidence`);
    expect(quotes.json.data.evidence).toEqual([]);
    const oldQuotes = await get(`/memories/${old.id}/evidence`);
    expect(oldQuotes.json.data.evidence).toHaveLength(1);
    const edges = await db
      .select()
      .from(schema.memoryRelationships)
      .where(eq(schema.memoryRelationships.targetClaimId, rival.id));
    expect(edges[0].txExpiredAt).not.toBeNull();

    const history = await get(`/memories/${old.id}/history`);
    expect(history.json.data.versions.map((v: Json) => v.id)).toEqual([
      old.id,
      json.data.id,
    ]);
    expect(history.json.data.replacements).toMatchObject([
      {
        memoryId: json.data.id,
        replacedMemoryId: old.id,
        reason: "Wrong country",
      },
    ]);

    const search = await app.request("/v1/memories/search", {
      method: "POST",
      headers: {
        "x-test-clerk-user-id": ownerId,
        "x-org-id": scope.orgId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ workspace: slug, query: "quokkas" }),
    });
    const found = ((await search.json()) as Json).data.results;
    // Neither the old version nor the chunk that states it
    expect(
      found
        .filter((r: Json) => r.content.includes("Quokkas"))
        .map((r: Json) => r.id),
    ).toEqual([json.data.id]);
  });

  test("changes only the given fields, and embeds only new content", async () => {
    const { id: sourceId } = await addSource();
    const forgetAfter = new Date(Date.now() + HOUR);
    const old = await addClaim(sourceId, {
      occurredAt: new Date("2026-01-01T00:00:00Z"),
      forgetAfter,
      embedding: embedding(0.3),
    });
    const { json } = await correct(old.id, {
      kind: "goal",
      occurredAt: null,
    });
    expect(json.data).toMatchObject({
      content: "A fact",
      kind: "goal",
      occurredAt: null,
      forgetAfter: forgetAfter.toISOString(),
    });
    expect(embed).not.toHaveBeenCalled();
    const stored = await db
      .select({ embedding: schema.memoryClaims.embedding })
      .from(schema.memoryClaims)
      .where(eq(schema.memoryClaims.id, json.data.id));
    expect(stored[0].embedding?.[0]).toBeCloseTo(0.3);
  });

  test("lets one of two corrections at once through", async () => {
    const old = await addClaim((await addSource()).id);
    const results = await Promise.all([
      correct(old.id, { content: "One" }),
      correct(old.id, { content: "Two" }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const { json } = await get(`/memories/${old.id}/history`);
    expect(json.data.versions).toHaveLength(2);
  });

  test("409s for memories that are no longer active", async () => {
    const { id: sourceId } = await addSource();
    for (const values of [
      { status: "superseded" },
      { status: "retracted" },
      { status: "expired" },
      { forgetAfter: new Date(Date.now() - HOUR) },
    ] as const) {
      const claim = await addClaim(sourceId, values);
      const { status } = await correct(claim.id, { content: "New" });
      expect(status).toBe(409);
    }
    expect(embed).not.toHaveBeenCalled();
  });

  test("503s and changes nothing when embedding fails", async () => {
    const claim = await addClaim((await addSource()).id);
    embed.mockRejectedValue(new Error("secret upstream detail"));
    const { status, json } = await correct(claim.id, { content: "New" });
    expect(status).toBe(503);
    expect(JSON.stringify(json)).not.toContain("secret");
    expect(await statusOf(claim.id)).toBe("active");
  });

  test("checks access, scope and the body", async () => {
    const source = await addSource({}, otherScope);
    const claim = await addClaim(source.id, {}, otherScope);
    const mine = await addClaim((await addSource()).id);
    const pending = await addClaim(mine.sourceId, {
      status: "pending_review",
    });
    const content = "New";
    const other = { workspace: "other", content };
    expect((await correct(claim.id, other, memberId)).status).toBe(403);
    expect((await correct(claim.id, { content })).status).toBe(404);
    // The body decides, whatever the URL says
    expect(
      (await correct(claim.id, { content }, ownerId, "?workspace=other"))
        .status,
    ).toBe(404);
    expect((await correct(pending.id, { content })).status).toBe(404);
    for (const body of [
      { workspace: undefined, content },
      {},
      { reason: "Only a reason" },
      { content: " " },
      { content: "x".repeat(2001) },
      { content: "A fact" }, // Nothing changes
      { kind: "rumour" },
      { occurredAt: "yesterday" },
      { occurredAt: "0000-01-01T00:00:00Z" },
      { occurredAt: "9999-12-31T23:59:59-10:00" },
      { forgetAfter: "2020-01-01T00:00:00Z" },
      { forgetAfter: null }, // Already empty
      { content, conten: "typo" },
    ]) {
      expect((await correct(mine.id, body)).status).toBe(400);
    }
    expect(await statusOf(mine.id)).toBe("active");
  });
});

describe("GET /v1/memories/:id/history", () => {
  const replace = (memoryId: string, replacedId: string, reason: string) =>
    db.insert(schema.memoryRelationships).values({
      ...scope,
      sourceClaimId: memoryId,
      targetClaimId: replacedId,
      relation: "UPDATES",
      reason,
    });
  const version = (sourceId: string, day: number, active = false) =>
    addClaim(sourceId, {
      status: active ? "active" : "superseded",
      recordedAt: new Date(Date.UTC(2026, 0, day)),
    });

  test("returns the same chain, with a merge, from any version", async () => {
    const { id: sourceId } = await addSource();
    const a = await version(sourceId, 1);
    const b = await version(sourceId, 2);
    const merged = await version(sourceId, 3);
    const current = await version(sourceId, 4, true);
    const unrelated = await version(sourceId, 5, true);
    await replace(merged.id, a.id, "Moved");
    await replace(merged.id, b.id, "Same fact");
    await replace(current.id, merged.id, "Moved again");
    // Only UPDATES edges are history
    await db.insert(schema.memoryRelationships).values({
      ...scope,
      sourceClaimId: current.id,
      targetClaimId: unrelated.id,
      relation: "CONTRADICTS",
    });

    const { status, json } = await get(`/memories/${current.id}/history`);
    expect(status).toBe(200);
    expect(json.data.truncated).toBe(false);
    expect(json.data.versions.map((v: Json) => v.id)).toEqual([
      a.id,
      b.id,
      merged.id,
      current.id,
    ]);
    expect(
      json.data.replacements.map((r: Json) => [
        r.memoryId,
        r.replacedMemoryId,
        r.reason,
      ]),
    ).toEqual([
      [merged.id, a.id, "Moved"],
      [merged.id, b.id, "Same fact"],
      [current.id, merged.id, "Moved again"],
    ]);
    for (const { id } of [a, b, merged]) {
      const other = await get(`/memories/${id}/history`);
      expect(other.json.data).toEqual(json.data);
    }
  });

  test("ends on a cycle", async () => {
    const { id: sourceId } = await addSource();
    const a = await version(sourceId, 1);
    const b = await version(sourceId, 2);
    await replace(b.id, a.id, "1");
    await replace(a.id, b.id, "2");
    const { json } = await get(`/memories/${a.id}/history`);
    expect(json.data.versions).toHaveLength(2);
  });

  test("handles no history, a retraction and a hidden memory", async () => {
    const { id: sourceId } = await addSource();
    const claim = await addClaim(sourceId, {
      status: "retracted",
      retractionReason: "Wrong",
    });
    const { json } = await get(`/memories/${claim.id}/history`);
    expect(json.data).toMatchObject({
      versions: [{ id: claim.id, retractionReason: "Wrong" }],
      replacements: [],
      truncated: false,
    });
    const pending = await addClaim(sourceId, { status: "pending_review" });
    expect((await get(`/memories/${pending.id}/history`)).status).toBe(404);
  });

  test("limits very long histories", async () => {
    const { id: sourceId } = await addSource();
    const rows = await db
      .insert(schema.memoryClaims)
      .values(
        Array.from({ length: 202 }, () => ({
          ...scope,
          sourceId,
          content: "v",
          kind: "fact" as const,
          status: "superseded" as const,
        })),
      )
      .returning({ id: schema.memoryClaims.id });
    await db.insert(schema.memoryRelationships).values(
      rows.slice(1).map((row, i) => ({
        ...scope,
        sourceClaimId: row.id,
        targetClaimId: rows[i].id,
        relation: "UPDATES" as const,
      })),
    );
    const { json } = await get(`/memories/${rows[0].id}/history`);
    expect(json.data.truncated).toBe(true);
    expect(json.data.versions).toHaveLength(200);
    expect(json.data.replacements).toHaveLength(199);
  });
});

describe("GET /v1/sources/:id/chunks", () => {
  const indexes = (json: Json) =>
    json.data.chunks.map((c: Json) => c.chunkIndex);

  test("pages through the text in order", async () => {
    const source = await addSource();
    // Inserted out of order, with a gap
    for (const i of [3, 0, 5, 1, 2]) await addChunk(source.id, i, `text ${i}`);
    const path = `/sources/${source.id}/chunks`;
    const first = await get(path, { limit: "3" });
    expect(first.status).toBe(200);
    expect(indexes(first.json)).toEqual([0, 1, 2]);
    expect(first.json.data.chunks[0]).toEqual({
      id: expect.any(String),
      chunkIndex: 0,
      text: "text 0",
      headingPath: null,
      startOffset: 0,
      endOffset: 6,
      offsetsApproximate: false,
    });
    const cursor = first.json.data.nextCursor;
    const last = await get(path, { limit: "3", cursor });
    expect(indexes(last.json)).toEqual([3, 5]);
    expect(last.json.data.nextCursor).toBeNull();
  });

  test("reads around a quote, whose offsets match the text", async () => {
    const source = await addSource();
    const rows = [];
    for (let i = 0; i < 7; i++) {
      rows.push(await addChunk(source.id, i, `👋 Ada said ${i}.`));
    }
    const quoted = rows[3];
    const claim = await addClaim(source.id);
    const startOffset = quoted.rawText.indexOf("said 3");
    await db.insert(schema.evidence).values({
      claimId: claim.id,
      chunkId: quoted.id,
      excerpt: "said 3",
      startOffset,
      endOffset: startOffset + 6,
    });
    const [quote] = (await get(`/memories/${claim.id}/evidence`)).json.data
      .evidence;

    const path = `/sources/${quote.sourceId}/chunks`;
    const around = quote.chunkId;
    const { json } = await get(path, { around, before: "1", after: "2" });
    expect(indexes(json)).toEqual([2, 3, 4, 5]);
    const text = json.data.chunks[1].text;
    expect(text.slice(quote.startOffset, quote.endOffset)).toBe(quote.excerpt);
    // The cursor reads on after the window
    const { nextCursor: cursor } = json.data;
    expect(indexes((await get(path, { cursor })).json)).toEqual([6]);

    expect(indexes((await get(path, { around })).json)).toEqual([
      1, 2, 3, 4, 5,
    ]);
    const only = await get(path, { around, before: "0", after: "0" });
    expect(indexes(only.json)).toEqual([3]);
    const start = await get(path, { around: rows[0].id, after: "20" });
    expect(indexes(start.json)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(start.json.data.nextCursor).toBeNull();
  });

  test("rejects other sources' chunks and invalid queries", async () => {
    const source = await addSource();
    const path = `/sources/${source.id}/chunks`;
    expect((await get(path)).json.data).toEqual({
      chunks: [],
      nextCursor: null,
    });
    const foreign = await addChunk((await addSource()).id, 0, "x");
    expect((await get(path, { around: foreign.id })).status).toBe(404);
    for (const query of [
      { around: "nope" },
      { around: foreign.id, cursor: "1" },
      { before: "1" },
      { around: foreign.id, after: "21" },
      { cursor: "-1" },
      { cursor: "99999999999" },
    ] as Record<string, string>[]) {
      expect([query, (await get(path, query)).status]).toEqual([query, 400]);
    }
  });
});

describe("GET /v1/ingestions/:id", () => {
  const read = async (
    values: Partial<typeof schema.ingestions.$inferInsert>,
  ) => {
    const { id } = await addIngestion((await addSource()).id, values);
    const { status, json } = await get(`/ingestions/${id}`);
    expect(status).toBe(200);
    return json.data;
  };

  test("reports progress without raw text, storage keys or telemetry", async () => {
    const data = await read({
      status: "indexing",
      totalChunks: 4,
      processedChunks: 1,
    });
    expect(data).toMatchObject({
      status: "indexing",
      dreamingStatus: "pending",
      totalChunks: 4,
      processedChunks: 1,
      failedChunks: 0,
      completedAt: null,
      error: null,
    });
    expect(Object.keys(data).sort()).toEqual([
      "completedAt",
      "createdAt",
      "dreamingStatus",
      "error",
      "failedChunks",
      "fileName",
      "id",
      "operation",
      "processedChunks",
      "repeatedIngestionIds",
      "sourceId",
      "sourceType",
      "status",
      "taskType",
      "totalChunks",
    ]);
  });

  test("describes failures without the stored error", async () => {
    const errorMessage = "connect ECONNREFUSED postgres://user:pass@db/prod";
    const failed = await read({ status: "failed", errorMessage });
    expect(failed.error.stage).toBe("indexing");
    const undreamed = await read({
      status: "completed",
      dreamingStatus: "failed",
      errorMessage,
    });
    expect(undreamed.error.stage).toBe("dreaming");
    expect(JSON.stringify([failed, undreamed])).not.toContain("postgres://");
  });

  test("reports completed, only_rag and repeated ingestions", async () => {
    const done = await read({
      status: "completed",
      dreamingStatus: "completed",
    });
    expect(done).toMatchObject({ error: null, repeatedIngestionIds: null });
    const rag = await read({
      status: "completed",
      dreamingStatus: "skipped",
      taskType: "only_rag",
    });
    expect(rag).toMatchObject({ taskType: "only_rag", error: null });
    const repeatedIngestionIds = [crypto.randomUUID()];
    const repeat = await read({
      status: "completed",
      operation: "append",
      dreamingStatus: "skipped",
      repeatedIngestionIds,
    });
    expect(repeat).toMatchObject({ operation: "append", repeatedIngestionIds });
  });
});

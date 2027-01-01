import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { db, eq, schema, sql } from "@whimsync/db";
import {
  createWorkspaceFixture,
  type Json,
  type WorkspaceFixture,
} from "./workspaceFixture";

let f: WorkspaceFixture;

beforeAll(async () => {
  f = await createWorkspaceFixture();
});
afterAll(() => f.cleanup());

/** Two active memories of one new source, with an open conflict. */
async function addConflict() {
  const { id: sourceId } = await f.addSource();
  const a = await f.addClaim(sourceId, { content: "Ada lives in Rome" });
  const b = await f.addClaim(sourceId, { content: "Ada lives in Oslo" });
  const edge = await f.addEdge(b.id, a.id, { reason: "Two cities" });
  return { sourceId, a, b, edge };
}

const listed = async (query: Record<string, string>) =>
  (await f.get("/conflicts", query)).json.data.conflicts as Json[];

describe("GET /v1/conflicts", () => {
  test("returns both memories with their quotes", async () => {
    const { sourceId, a, b, edge } = await addConflict();
    const chunk = await f.addChunk(sourceId, 0, "Ada lives in Rome");
    await db.insert(schema.evidence).values({
      claimId: a.id,
      chunkId: chunk.id,
      excerpt: "Ada lives in Rome",
    });
    const { status, json } = await f.get("/conflicts", { sourceId });
    expect(status).toBe(200);
    expect(json.data.nextCursor).toBeNull();
    expect(json.data.conflicts).toHaveLength(1);
    expect(json.data.conflicts[0]).toMatchObject({
      id: edge.id,
      reason: "Two cities",
      foundAt: edge.txCreatedAt.toISOString(),
      memories: [
        {
          id: a.id,
          sourceTitle: "Notes",
          evidence: [{ excerpt: "Ada lives in Rome", chunkId: chunk.id }],
        },
        { id: b.id, evidence: [] },
      ],
    });
    expect(json.data.conflicts[0].memories[0].embedding).toBeUndefined();
  });

  test("lists a pair recorded in both directions once", async () => {
    const { sourceId, a, b, edge } = await addConflict();
    await f.addEdge(a.id, b.id, { reason: "Again" });
    expect((await listed({ sourceId })).map((c) => c.id)).toEqual([edge.id]);
  });

  test("leaves out closed conflicts, memories no longer current and other relations", async () => {
    const { sourceId, a } = await addConflict();
    const past = new Date(Date.now() - 1000);
    for (const values of [
      { status: "superseded" },
      { status: "retracted" },
      { status: "expired" },
      { status: "pending_review" },
      { forgetAfter: past },
    ] as const) {
      const rival = await f.addClaim(sourceId, values);
      await f.addEdge(rival.id, a.id);
      await f.addEdge(a.id, rival.id);
    }
    const third = await f.addClaim(sourceId);
    const closed = await f.addEdge(third.id, a.id);
    await db
      .update(schema.memoryRelationships)
      .set({ txExpiredAt: sql`now()` })
      .where(eq(schema.memoryRelationships.id, closed.id));
    await f.addEdge(third.id, a.id, { relation: "DERIVES" });
    expect(await listed({ sourceId })).toHaveLength(1);
  });

  test("filters by either memory's source and pages newest first", async () => {
    const { a, edge } = await addConflict();
    const second = await f.addSource();
    const expected: string[] = [];
    for (let i = 0; i < 5; i++) {
      const claim = await f.addClaim(second.id);
      const row = await f.addEdge(claim.id, a.id);
      expected.unshift(row.id);
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const { json }: { json: Json } = await f.get("/conflicts", {
        sourceId: second.id,
        limit: "2",
        ...(cursor ? { cursor } : {}),
      });
      seen.push(...json.data.conflicts.map((c: Json) => c.id));
      cursor = json.data.nextCursor;
    } while (cursor);
    expect(seen).toEqual(expected);
    const first = await listed({ sourceId: a.sourceId });
    expect(first.map((c) => c.id)).toEqual([...expected, edge.id]);
  });

  test("checks access, scope and the query", async () => {
    const source = await f.addSource({}, f.otherScope);
    const a = await f.addClaim(source.id, {}, f.otherScope);
    const b = await f.addClaim(source.id, {}, f.otherScope);
    await f.addEdge(a.id, b.id, f.otherScope);
    expect(await listed({ sourceId: source.id })).toEqual([]);
    const viewer = await f.get(
      "/conflicts",
      { workspace: "other" },
      f.memberId,
    );
    expect(viewer.json.data.conflicts).toHaveLength(1);
    expect((await f.get("/conflicts", {}, f.memberId)).status).toBe(403);
    expect((await f.request("GET", "/conflicts")).status).toBe(400);
    expect((await f.get("/conflicts", { source: "x" })).status).toBe(400);
  });
});

describe("POST /v1/conflicts/:id/resolve", () => {
  const resolve = (id: string, body: object, userId?: string) =>
    f.request("POST", `/conflicts/${id}/resolve`, { body, userId });
  const statusOf = async (id: string) =>
    (await f.get(`/memories/${id}`)).json.data.status;

  test("retracts the other memory and closes the conflict both ways", async () => {
    const { sourceId, a, b, edge } = await addConflict();
    await f.addEdge(a.id, b.id);
    const { status, json } = await resolve(edge.id, {
      keepMemoryId: a.id,
      reason: "Ada confirmed it",
    });
    expect(status).toBe(200);
    expect(json.data).toMatchObject({
      id: edge.id,
      kept: { id: a.id, status: "active" },
      retired: {
        id: b.id,
        status: "retracted",
        retractionReason: "Ada confirmed it",
      },
    });
    expect(await listed({ sourceId })).toEqual([]);

    // Already closed: nothing changes, whichever memory is chosen
    for (const keepMemoryId of [a.id, b.id]) {
      expect((await resolve(edge.id, { keepMemoryId })).status).toBe(409);
    }
    expect(await statusOf(a.id)).toBe("active");
  });

  test("takes the kept memory's id in upper case", async () => {
    const { a, b, edge } = await addConflict();
    const keepMemoryId = a.id.toUpperCase();
    expect((await resolve(edge.id, { keepMemoryId })).status).toBe(200);
    expect(await statusOf(a.id)).toBe("active");
    expect(await statusOf(b.id)).toBe("retracted");
  });

  test("leaves the kept memory's other conflicts open", async () => {
    const { sourceId, a, b, edge } = await addConflict();
    const third = await f.addClaim(sourceId);
    const other = await f.addEdge(third.id, a.id);
    const { json } = await resolve(edge.id, { keepMemoryId: a.id });
    expect(json.data.retired.id).toBe(b.id);
    expect(json.data.retired.retractionReason).toContain(a.id);
    expect((await listed({ sourceId })).map((c) => c.id)).toEqual([other.id]);
  });

  test("lets one of two opposite answers at once through", async () => {
    const { a, b, edge } = await addConflict();
    const results = await Promise.all([
      resolve(edge.id, { keepMemoryId: a.id }),
      resolve(edge.id, { keepMemoryId: b.id }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const statuses = [await statusOf(a.id), await statusOf(b.id)];
    expect(statuses.sort()).toEqual(["active", "retracted"]);
  });

  test("409s when a memory has stopped being current", async () => {
    const { sourceId, a } = await addConflict();
    const due = await f.addClaim(sourceId, {
      forgetAfter: new Date(Date.now() - 1000),
    });
    const edge = await f.addEdge(due.id, a.id);
    expect((await resolve(edge.id, { keepMemoryId: a.id })).status).toBe(409);
  });

  test("checks access, scope and the body", async () => {
    const { sourceId, a, b, edge } = await addConflict();
    const stranger = await f.addClaim(sourceId);
    const keep = { keepMemoryId: a.id };
    expect((await resolve(edge.id, { keepMemoryId: stranger.id })).status).toBe(
      400,
    );
    expect((await resolve(edge.id, {})).status).toBe(400);
    expect((await resolve(edge.id, { ...keep, x: 1 })).status).toBe(400);
    const elsewhere = { ...keep, workspace: "other" };
    expect((await resolve(edge.id, elsewhere)).status).toBe(404);
    expect((await resolve(edge.id, elsewhere, f.memberId)).status).toBe(403);
    // Only conflicts can be resolved
    const derived = await f.addEdge(a.id, b.id, { relation: "DERIVES" });
    expect((await resolve(derived.id, keep)).status).toBe(404);
    expect(await statusOf(b.id)).toBe("active");
  });
});

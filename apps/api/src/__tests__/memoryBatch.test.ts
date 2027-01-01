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
import { and, asc, db, eq, schema } from "@whimsync/db";
import { chunkingQueue } from "../lib/queue";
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

const sourceCount = async () =>
  (
    await db
      .select({ id: schema.sources.id })
      .from(schema.sources)
      .where(eq(schema.sources.workspaceId, f.scope.workspaceId))
  ).length;

describe("POST /v1/memories/batch", () => {
  let add: Mock<typeof chunkingQueue.add>;
  beforeEach(() => {
    add = spyOn(chunkingQueue, "add").mockResolvedValue({} as never);
  });
  afterEach(() => {
    add.mockRestore();
  });

  const batch = (items: unknown, body: object = {}, userId?: string) =>
    f.request("POST", "/memories/batch", { body: { items, ...body }, userId });

  test("returns results in order, and appends to a repeated customId", async () => {
    const existing = await f.addSource();
    const { status, json } = await batch([
      { text: "First", customId: "chat" },
      { text: "Second", sourceId: existing.id, metadata: { a: 1 } },
      { text: "Third", customId: "chat" },
      { text: "Fourth" },
    ]);
    expect(status).toBe(202);
    const { results } = json.data;
    expect(results.map((r: Json) => [r.status, r.error])).toEqual(
      Array(4).fill(["accepted", null]),
    );
    expect(results[1].sourceId).toBe(existing.id);
    expect(results[2].sourceId).toBe(results[0].sourceId);
    expect(results[3].sourceId).not.toBe(results[0].sourceId);
    expect(add).toHaveBeenCalledTimes(4);
    const texts = await db
      .select({ text: schema.ingestions.rawText })
      .from(schema.ingestions)
      .where(eq(schema.ingestions.sourceId, results[0].sourceId))
      .orderBy(asc(schema.ingestions.createdAt));
    expect(texts.map((row) => row.text)).toEqual(["First", "Third"]);
    for (const { ingestionId } of results) {
      expect((await f.get(`/ingestions/${ingestionId}`)).status).toBe(200);
    }
  });

  test("takes a sourceId in upper case", async () => {
    const { id } = await f.addSource();
    const sourceId = id.toUpperCase();
    const { status, json } = await batch([{ text: "First", sourceId }]);
    expect(status).toBe(202);
    expect(json.data.results[0].sourceId).toBe(id);
    // Both spellings name one source
    const mixed = [
      { text: "a", sourceId },
      { text: "b", sourceId: id, mode: "replace" },
    ];
    expect((await batch(mixed)).status).toBe(400);
  });

  test("rejects the whole request before storing anything", async () => {
    const source = await f.addSource({ customId: "both-names" });
    const foreign = await f.addSource({}, f.otherScope);
    const before = await sourceCount();
    const ok = { text: "Fine" };
    for (const [items, expected] of [
      [[ok, { text: " " }], 400],
      [[ok, { text: "x", workspace: "other" }], 400],
      [[ok, { text: "x", sourceId: source.id, customId: "c" }], 400],
      [[ok, { text: "x", sourceId: crypto.randomUUID() }], 404],
      [[ok, { text: "x", sourceId: foreign.id }], 404],
      [[], 400],
      [Array(101).fill(ok), 400],
      // Replace mixed with others, by either name of the source
      [
        [
          { text: "a", customId: "new" },
          { text: "b", customId: "new", mode: "replace" },
        ],
        400,
      ],
      [
        [
          { text: "a", customId: "both-names", mode: "replace" },
          { text: "b", sourceId: source.id },
        ],
        400,
      ],
    ] as const) {
      expect((await batch(items)).status).toBe(expected);
    }
    expect(await sourceCount()).toBe(before);
    expect(add).not.toHaveBeenCalled();
    const alone = [{ text: "b", sourceId: source.id, mode: "replace" }];
    expect((await batch(alone)).status).toBe(202);
  });

  test("reports items from a queue failure on as failed", async () => {
    add.mockResolvedValueOnce({} as never).mockRejectedValue(new Error("down"));
    const before = await sourceCount();
    const items = ["a", "b", "c"].map((text) => ({ text }));
    const { status, json } = await batch(items);
    expect(status).toBe(202);
    const { results } = json.data;
    expect(results.map((r: Json) => r.status)).toEqual([
      "accepted",
      "failed",
      "failed",
    ]);
    expect(results[1].error.code).toBe("SERVICE_UNAVAILABLE");
    // Stored and marked, while the last was not tried
    const failed = await f.get(`/ingestions/${results[1].ingestionId}`);
    expect(failed.json.data.status).toBe("failed");
    expect(results[2].ingestionId).toBeNull();
    expect(add).toHaveBeenCalledTimes(2);
    expect(await sourceCount()).toBe(before + 2);

    expect((await batch(items)).status).toBe(503);
  });

  test("checks access and the body size", async () => {
    const items = [{ text: "Hi" }];
    const other = { workspace: "other" };
    expect((await batch(items, other, f.memberId)).status).toBe(403);
    expect((await batch(items, { workspace: undefined })).status).toBe(400);
    const big = Array(100).fill({
      text: "x",
      metadata: { a: "y".repeat(6e4) },
    });
    expect((await batch(big)).status).toBe(413);
  });
});

describe("POST /v1/memories/batch/forget", () => {
  const forget = (ids: string[], body: object = {}, userId?: string) =>
    f.request("POST", "/memories/batch/forget", {
      body: { ids, ...body },
      userId,
    });

  test("gives one result per distinct id and logs only real changes", async () => {
    const { id: sourceId } = await f.addSource();
    const active = await f.addClaim(sourceId);
    const second = await f.addClaim(sourceId);
    const retracted = await f.addClaim(sourceId, {
      status: "retracted",
      retractionReason: "Earlier",
    });
    const superseded = await f.addClaim(sourceId, { status: "superseded" });
    const due = await f.addClaim(sourceId, {
      forgetAfter: new Date(Date.now() - 1000),
    });
    const pending = await f.addClaim(sourceId, { status: "pending_review" });
    const foreignSource = await f.addSource({}, f.otherScope);
    const foreign = await f.addClaim(foreignSource.id, {}, f.otherScope);
    await f.addEdge(active.id, second.id);

    const { status, json } = await forget(
      [
        active.id.toUpperCase(),
        retracted.id,
        superseded.id,
        due.id,
        pending.id,
        foreign.id,
        active.id,
        second.id,
      ],
      { reason: "Cleanup" },
    );
    expect(status).toBe(200);
    expect(json.data.results).toEqual([
      { id: active.id, result: "forgotten" },
      { id: retracted.id, result: "already_forgotten" },
      { id: superseded.id, result: "not_active", status: "superseded" },
      { id: due.id, result: "not_active", status: "expired" },
      { id: pending.id, result: "not_found" },
      { id: foreign.id, result: "not_found" },
      { id: second.id, result: "forgotten" },
    ]);
    const reasonOf = async (id: string) =>
      (await f.get(`/memories/${id}`)).json.data.retractionReason;
    expect(await reasonOf(active.id)).toBe("Cleanup");
    expect(await reasonOf(retracted.id)).toBe("Earlier");
    const [untouched] = await db
      .select()
      .from(schema.memoryClaims)
      .where(eq(schema.memoryClaims.id, foreign.id));
    expect(untouched.status).toBe("active");
    const open = await f.get("/conflicts", { sourceId });
    expect(open.json.data.conflicts).toEqual([]);
    const logged = await db
      .select({ id: schema.memoryChanges.memoryId })
      .from(schema.memoryChanges)
      .where(
        and(
          eq(schema.memoryChanges.workspaceId, f.scope.workspaceId),
          eq(schema.memoryChanges.type, "retracted"),
        ),
      );
    expect(logged.map((row) => row.id).sort()).toEqual(
      [active.id, second.id].sort(),
    );
  });

  test("opposite orders at once do not deadlock", async () => {
    const { id: sourceId } = await f.addSource();
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) ids.push((await f.addClaim(sourceId)).id);
    const responses = await Promise.all([
      forget(ids),
      forget([...ids].reverse()),
    ]);
    const results = responses.flatMap((r) => r.json.data.results);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    expect(results.filter((r: Json) => r.result === "forgotten")).toHaveLength(
      20,
    );
  });

  test("checks access and the body", async () => {
    const id = crypto.randomUUID();
    const other = { workspace: "other" };
    expect((await forget([id], other, f.memberId)).status).toBe(403);
    expect((await forget([])).status).toBe(400);
    expect((await forget(["nope"])).status).toBe(400);
    expect((await forget(Array(101).fill(id))).status).toBe(400);
    expect((await forget([id], { workspace: undefined })).status).toBe(400);
  });
});

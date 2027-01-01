import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import * as embeddingService from "@whimsync/ai/embeddingService";
import {
  db,
  eq,
  pruneMemoryChanges,
  recordMemoryChanges,
  schema,
  sql,
} from "@whimsync/db";
import { encodeChangeCursor } from "../lib/changeCursor";
import { chunkingQueue } from "../lib/queue";
import {
  createWorkspaceFixture,
  type Json,
  type WorkspaceFixture,
} from "./workspaceFixture";

const DAY = 86_400_000;
let f: WorkspaceFixture;
let cursor: string;

const changes = async (query: Record<string, string> = {}) =>
  (await f.get("/memories/changes", query)).json.data;
/** Changes since the test began, as `[memory, type, replacement]`. */
const recorded = async () =>
  (await changes({ since: cursor })).changes.map((c: Json) => [
    c.memoryId,
    c.type,
    c.replacedByMemoryId,
  ]);
const created = (memoryId: string) => ({
  ...f.scope,
  memoryId,
  type: "created" as const,
});

beforeAll(async () => {
  f = await createWorkspaceFixture();
});
beforeEach(async () => {
  cursor = (await changes()).nextCursor;
});
afterAll(() => f.cleanup());

describe("GET /v1/memories/changes", () => {
  test("records forgetting, correcting and resolving a conflict", async () => {
    const embed = spyOn(
      embeddingService,
      "generateTextEmbeddingsBatch",
    ).mockResolvedValue([new Array<number>(768).fill(0.1)]);
    const { id: sourceId } = await f.addSource();
    const a = await f.addClaim(sourceId);
    const b = await f.addClaim(sourceId);
    const c = await f.addClaim(sourceId);
    const body = {};
    await f.request("POST", `/memories/${a.id}/forget`, { body });
    // Changes nothing, so it is not logged again
    await f.request("POST", `/memories/${a.id}/forget`, { body });
    const { json } = await f.request("PATCH", `/memories/${b.id}`, {
      body: { content: "Corrected" },
    });
    const corrected = json.data.id;
    const edge = await f.addEdge(c.id, corrected);
    await f.request("POST", `/conflicts/${edge.id}/resolve`, {
      body: { keepMemoryId: c.id },
    });
    embed.mockRestore();
    expect(await recorded()).toEqual([
      [a.id, "retracted", null],
      [corrected, "created", null],
      [b.id, "replaced", corrected],
      [corrected, "retracted", null],
    ]);
  });

  test("records memories deleted with their source or by replace, but not pending ones", async () => {
    const queue = spyOn(chunkingQueue, "add").mockResolvedValue({} as never);
    const ids: string[] = [];
    const sources = [await f.addSource(), await f.addSource()];
    for (const { id } of sources) {
      const claims = [
        await f.addClaim(id),
        await f.addClaim(id, { status: "superseded" }),
      ];
      ids.push(...claims.map((claim) => claim.id));
      await f.addClaim(id, { status: "pending_review" });
    }
    const query = new URLSearchParams({ workspace: f.slug });
    await f.request("DELETE", `/sources/${sources[0].id}?${query}`);
    const { status } = await f.request("POST", "/memories", {
      body: { text: "New text", sourceId: sources[1].id, mode: "replace" },
    });
    queue.mockRestore();
    expect(status).toBe(202);
    const rows = await recorded();
    expect(rows.map((row: Json) => row[0]).sort()).toEqual(ids.sort());
    expect(new Set(rows.map((row: Json) => row[1]))).toEqual(
      new Set(["deleted"]),
    );
  });

  test("misses nothing when transactions overlap", async () => {
    const [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
    let blocked: Promise<unknown> | undefined;
    await db.transaction(async (tx) => {
      await recordMemoryChanges(tx, [created(first)]);
      blocked = db.transaction((other) =>
        recordMemoryChanges(other, [created(second)]),
      );
      await Bun.sleep(200);
      // The second would otherwise be readable now, and the cursor would then
      // skip the first
      const page = await changes({ since: cursor });
      expect(page.changes).toEqual([]);
      cursor = page.nextCursor;
    });
    await blocked;
    expect((await recorded()).map((row: Json) => row[0])).toEqual([
      first,
      second,
    ]);
  });

  test("many writers and a polling reader agree", async () => {
    const written: string[] = [];
    let done = false;
    const writers = Promise.all(
      Array.from({ length: 8 }, async () => {
        for (let i = 0; i < 10; i++) {
          const id = crypto.randomUUID();
          await db.transaction(async (tx) => {
            await recordMemoryChanges(tx, [created(id)]);
            await Bun.sleep(Math.random() * 3);
          });
          written.push(id);
        }
      }),
    ).then(() => {
      done = true;
    });
    const read: string[] = [];
    let last = false;
    while (!last) {
      last = done;
      const page = await changes({ since: cursor, limit: "7" });
      read.push(...page.changes.map((c: Json) => c.memoryId));
      cursor = page.nextCursor;
      if (page.hasMore) last = false;
    }
    await writers;
    expect(read.length).toBe(80);
    expect(read.sort()).toEqual(written.sort());
  });

  test("starts from a time, and pages with hasMore", async () => {
    const ids = [1, 2, 3].map(() => crypto.randomUUID());
    const old = crypto.randomUUID();
    await db.transaction((tx) => recordMemoryChanges(tx, [created(old)]));
    await Bun.sleep(5);
    const since = new Date().toISOString();
    await Bun.sleep(5);
    await db.transaction((tx) => recordMemoryChanges(tx, ids.map(created)));
    const first = await changes({ since, limit: "2" });
    expect(first.hasMore).toBe(true);
    const second = await changes({ since: first.nextCursor, limit: "2" });
    expect(second.hasMore).toBe(false);
    expect(
      [...first.changes, ...second.changes].map((c: Json) => c.memoryId),
    ).toEqual(ids);
    const end = await changes({ since: second.nextCursor });
    expect(end).toMatchObject({ changes: [], hasMore: false });
  });

  test("410s when changes after `since` may be gone, and prunes only those", async () => {
    const at = (days: number) => new Date(Date.now() - days * DAY);
    for (const days of [89, 91]) {
      const since = at(days);
      const status = days < 90 ? 200 : 410;
      const fromTime = { since: since.toISOString() };
      expect((await f.get("/memories/changes", fromTime)).status).toBe(status);
      const fromCursor = {
        since: encodeChangeCursor({ position: 0, at: since }),
      };
      const { json, ...res } = await f.get("/memories/changes", fromCursor);
      expect(res.status).toBe(status);
      if (status === 410) expect(json.error.code).toBe("GONE");
    }

    const ids = [89, 90.5, 92].map((days) => ({
      days,
      id: crypto.randomUUID(),
    }));
    await db
      .insert(schema.memoryChanges)
      .values(
        ids.map(({ days, id }) => ({ ...created(id), changedAt: at(days) })),
      );
    await pruneMemoryChanges();
    const left = await db
      .select({ id: schema.memoryChanges.memoryId })
      .from(schema.memoryChanges)
      .where(sql`${schema.memoryChanges.changedAt} < now() - interval '1 day'`);
    expect(left.map((row) => row.id).sort()).toEqual(
      ids
        .slice(0, 2)
        .map((row) => row.id)
        .sort(),
    );
  });

  test("goes with its workspace", async () => {
    const [workspace] = await db
      .insert(schema.workspaces)
      .values({ orgId: f.scope.orgId, slug: "gone", name: "Gone" })
      .returning();
    const workspaceId = workspace.id;
    await db.transaction((tx) =>
      recordMemoryChanges(tx, [
        { ...created(crypto.randomUUID()), workspaceId },
      ]),
    );
    await db
      .delete(schema.workspaces)
      .where(eq(schema.workspaces.id, workspaceId));
    const rows = await db
      .select()
      .from(schema.memoryChanges)
      .where(eq(schema.memoryChanges.workspaceId, workspaceId));
    expect(rows).toEqual([]);
  });

  test("checks access, scope and the query", async () => {
    const id = crypto.randomUUID();
    await db.transaction((tx) =>
      recordMemoryChanges(tx, [{ ...created(id), ...f.otherScope }]),
    );
    expect(await recorded()).toEqual([]);
    const other = { workspace: "other", since: cursor };
    const viewer = await f.get("/memories/changes", other, f.memberId);
    expect(viewer.json.data.changes).toHaveLength(1);
    expect((await f.get("/memories/changes", {}, f.memberId)).status).toBe(403);
    expect((await f.request("GET", "/memories/changes")).status).toBe(400);
    for (const query of [
      { since: "yesterday" },
      { since: "2026-01-01" },
      { since: Buffer.from("[1]").toString("base64url") },
      { limit: "501" },
      { until: "x" },
    ] as Record<string, string>[]) {
      expect((await f.get("/memories/changes", query)).status).toBe(400);
    }
  });
});

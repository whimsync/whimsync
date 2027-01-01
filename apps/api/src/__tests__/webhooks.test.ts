import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { WEBHOOK_EVENTS } from "@whimsync/core";
import {
  and,
  asc,
  db,
  eq,
  recordMemoryChanges,
  schema,
  sql,
} from "@whimsync/db";
import {
  createWorkspaceFixture,
  type Json,
  type WorkspaceFixture,
} from "./workspaceFixture";

const { ingestions, webhookDeliveries, webhooks } = schema;
let f: WorkspaceFixture;

beforeAll(async () => {
  f = await createWorkspaceFixture();
});
afterEach(async () => {
  await db.delete(webhooks).where(eq(webhooks.orgId, f.scope.orgId));
});
afterAll(() => f.cleanup());

const url = "https://example.com/hook";
const create = (body: object = {}, userId?: string) =>
  f.request("POST", "/webhooks", {
    body: { url, events: ["ingestion.failed"], ...body },
    userId,
  });
const remove = (id: string, query = `?workspace=${f.slug}`, userId?: string) =>
  f.request("DELETE", `/webhooks/${id}${query}`, { userId });

describe("Webhook registration", () => {
  test("returns the secret once, and lists webhooks without it", async () => {
    const { status, json } = await create({
      events: ["memory.created", "memory.created", "ingestion.searchable"],
    });
    expect(status).toBe(201);
    expect(json.data).toMatchObject({
      url,
      events: ["memory.created", "ingestion.searchable"],
      enabled: true,
      disabledAt: null,
      lastDelivery: null,
    });
    const { secret, ...shown } = json.data;
    expect(secret).toMatch(/^whsec_[\w-]{43}$/);

    const list = await f.get("/webhooks");
    expect(list.json.data.webhooks).toEqual([shown]);
    expect(JSON.stringify(list.json)).not.toContain(secret);

    await db.update(webhooks).set({
      disabledAt: sql`now()`,
      lastDeliveryAt: sql`now()`,
      lastStatusCode: 500,
      lastError: "The receiver answered 500",
    });
    const [failed] = (await f.get("/webhooks")).json.data.webhooks;
    expect(failed.enabled).toBe(false);
    expect(failed.lastDelivery).toMatchObject({
      succeeded: false,
      statusCode: 500,
      error: "The receiver answered 500",
    });
  });

  test("takes only public https URLs and known events", async () => {
    for (const bad of [
      "http://example.com",
      "ftp://example.com",
      "nope",
      "https://user:pass@example.com",
      "https://localhost/x",
      "https://redis:6379",
      "https://127.0.0.1",
      "https://2130706433", // 127.0.0.1 as one number
      "https://0x7f.1",
      "https://10.1.2.3",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]",
      "https://[::ffff:10.0.0.1]",
      "https://[fd00::1]",
      "https://[64:ff9b::a00:1]",
      "https://example.com/\0",
    ]) {
      expect([bad, (await create({ url: bad })).status]).toEqual([bad, 400]);
    }
    expect((await create({ url: "https://8.8.8.8/x" })).status).toBe(201);
    for (const body of [
      { events: [] },
      { events: ["memory.read"] },
      { workspace: undefined },
      { secret: "mine" },
    ]) {
      expect((await create(body)).status).toBe(400);
    }
  });

  test("is for workspace admins", async () => {
    const { json } = await create();
    const { id } = json.data;
    const elsewhere = { workspace: "other" };
    const setRole = (role: "viewer" | "editor" | "admin") =>
      db
        .update(schema.workspacePermissions)
        .set({ role })
        .where(eq(schema.workspacePermissions.userId, f.memberId));
    for (const role of ["viewer", "editor"] as const) {
      await setRole(role);
      expect((await create(elsewhere, f.memberId)).status).toBe(403);
      expect((await f.get("/webhooks", elsewhere, f.memberId)).status).toBe(
        403,
      );
      const query = "?workspace=other";
      expect((await remove(id, query, f.memberId)).status).toBe(403);
    }
    await setRole("admin");
    expect((await create(elsewhere, f.memberId)).status).toBe(201);
    // Not of this workspace
    expect((await remove(id, "?workspace=other", f.memberId)).status).toBe(404);
    const list = await f.get("/webhooks", elsewhere, f.memberId);
    expect(list.json.data.webhooks).toHaveLength(1);
    await setRole("viewer");
  });

  test("allows ten per workspace", async () => {
    for (let i = 0; i < 10; i++) expect((await create()).status).toBe(201);
    expect((await create()).status).toBe(409);
  });

  test("allows ten per workspace when created at once", async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, () => create()),
    );
    const count = (status: number) =>
      results.filter((r) => r.status === status).length;
    expect([count(201), count(409)]).toEqual([10, 10]);
  });

  test("deletes a webhook with its deliveries, once", async () => {
    const { id } = (await create()).json.data;
    await db.insert(webhookDeliveries).values({
      ...f.scope,
      webhookId: id,
      type: "ingestion.failed",
      data: {},
    });
    expect((await remove(id, "")).status).toBe(400);
    expect((await remove(id)).status).toBe(200);
    expect(await db.$count(webhookDeliveries)).toBe(0);
    expect((await remove(id)).status).toBe(404);
  });
});

describe("Ingestion events", () => {
  async function addIngestion() {
    const { id: sourceId } = await f.addSource();
    const [row] = await db
      .insert(ingestions)
      .values({
        ...f.scope,
        sourceId,
        sourceType: "inline_text",
        rawText: "x",
      })
      .returning();
    return row;
  }
  const change = (id: string, values: Json) =>
    db.update(ingestions).set(values).where(eq(ingestions.id, id));
  const queued = (webhookId: string) =>
    db
      .select({ type: webhookDeliveries.type, data: webhookDeliveries.data })
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.webhookId, webhookId))
      .orderBy(asc(webhookDeliveries.createdAt));

  test("are queued by whatever changes the ingestion, once per change", async () => {
    const all = (await create({ events: WEBHOOK_EVENTS })).json.data.id;
    const failures = (await create()).json.data.id;
    const elsewhere = await create({ workspace: "other" });
    const row = await addIngestion();
    const ids = { ingestionId: row.id, sourceId: row.sourceId };

    await change(row.id, { status: "chunking", dreamingStatus: "queued" });
    await change(row.id, { status: "completed" });
    // Nothing new
    await change(row.id, { status: "completed", totalChunks: 1 });
    await change(row.id, { dreamingStatus: "failed" });
    await change(row.id, { dreamingStatus: "completed" });
    // As the Python extractor does it
    const parsed = await addIngestion();
    await db.execute(
      sql`UPDATE ingestions SET status = 'failed'::ingestion_status, error_message = 'secret host', completed_at = NOW() WHERE id = ${parsed.id}::uuid`,
    );

    const failed = [
      { type: "ingestion.failed", data: { ...ids, stage: "dreaming" } },
      {
        type: "ingestion.failed",
        data: {
          ingestionId: parsed.id,
          sourceId: parsed.sourceId,
          stage: "indexing",
        },
      },
    ];
    expect(await queued(failures)).toEqual(failed);
    expect(await queued(all)).toEqual([
      { type: "ingestion.searchable", data: ids },
      failed[0],
      { type: "ingestion.memories_ready", data: ids },
      failed[1],
    ]);
    expect(await queued(elsewhere.json.data.id)).toEqual([]);
  });

  test("roll back with the change, and skip disabled webhooks", async () => {
    const { id } = (await create()).json.data;
    const row = await addIngestion();
    await db
      .transaction(async (tx) => {
        await tx
          .update(ingestions)
          .set({ status: "failed" })
          .where(eq(ingestions.id, row.id));
        throw new Error("rolled back");
      })
      .catch(() => {});
    expect(await queued(id)).toEqual([]);
    await db.update(webhooks).set({ disabledAt: sql`now()` });
    await change(row.id, { status: "failed" });
    expect(await queued(id)).toEqual([]);
  });

  test("a webhook deleted meanwhile does not break the change", async () => {
    const { id } = (await create()).json.data;
    const row = await addIngestion();
    let changed: Promise<unknown> | undefined;
    await db.transaction(async (tx) => {
      await tx.delete(webhooks).where(eq(webhooks.id, id));
      changed = change(row.id, { status: "failed" }).execute();
      await Bun.sleep(150);
    });
    await changed;
    const [after] = await db
      .select()
      .from(ingestions)
      .where(and(eq(ingestions.id, row.id)));
    expect(after.status).toBe("failed");
  });

  test("a new webhook starts at the end of the change log", async () => {
    await db.transaction((tx) =>
      recordMemoryChanges(tx, [
        { ...f.scope, memoryId: crypto.randomUUID(), type: "created" },
      ]),
    );
    const { id } = (await create()).json.data;
    const [row] = await db.select().from(webhooks).where(eq(webhooks.id, id));
    const [last] = await db
      .select({ position: sql<number>`max(position)::int` })
      .from(schema.memoryChanges)
      .where(eq(schema.memoryChanges.workspaceId, f.scope.workspaceId));
    expect(row.memoryPosition).toBe(last.position);
  });
});

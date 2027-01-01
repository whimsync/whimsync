import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { db, eq, schema } from "@whimsync/db";
import { Client } from "minio";
import { exportQueue } from "../lib/queue";
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
} from "./workspaceFixture";

const jobs = schema.exports;
let f: WorkspaceFixture;
// No worker runs here, and a job must not reach one
const add = spyOn(exportQueue, "add");
// Signing needs nothing else from object storage
const region = spyOn(Client.prototype, "getBucketRegionAsync");

beforeAll(async () => {
  f = await createWorkspaceFixture();
  add.mockImplementation(async () => ({}) as never);
  region.mockResolvedValue("us-east-1");
});
afterEach(async () => {
  add.mockClear();
  await db.delete(jobs).where(eq(jobs.orgId, f.scope.orgId));
});
afterAll(async () => {
  add.mockRestore();
  region.mockRestore();
  await f.cleanup();
});

const start = (body: object = {}, userId?: string) =>
  f.request("POST", "/exports", {
    body: { workspace: f.slug, ...body },
    userId,
  });
const setRole = (role: "viewer" | "editor" | "admin") =>
  db
    .update(schema.workspacePermissions)
    .set({ role })
    .where(eq(schema.workspacePermissions.userId, f.memberId));

describe("Exports", () => {
  test("start one at a time per workspace", async () => {
    const { status, json } = await start();
    expect(status).toBe(202);
    expect(json.data).toMatchObject({ status: "queued" });
    expect(add.mock.calls[0][1]).toEqual({ exportId: json.data.id });

    expect((await start()).status).toBe(409);
    expect((await start({ workspace: "other" })).status).toBe(202);
    await db
      .update(jobs)
      .set({ status: "failed" })
      .where(eq(jobs.id, json.data.id));
    expect((await start({ includeInactive: true })).status).toBe(202);
    expect((await start({ workspace: undefined })).status).toBe(400);
    expect((await start({ includeInactive: "yes" })).status).toBe(400);
  });

  test("fail when the queue is unreachable, without blocking the next", async () => {
    add.mockImplementationOnce(() => Promise.reject(new Error("redis host")));
    const { status, json } = await start();
    expect(status).toBe(503);
    expect(JSON.stringify(json)).not.toContain("redis host");
    const [row] = await db
      .select()
      .from(jobs)
      .where(eq(jobs.orgId, f.scope.orgId));
    expect(row.status).toBe("failed");
    expect((await start()).status).toBe(202);
  });

  test("give a download URL only while the file is there", async () => {
    const { id } = (await start()).json.data;
    const read = async () => (await f.get(`/exports/${id}`)).json.data;
    const set = (values: Partial<typeof jobs.$inferInsert>) =>
      db.update(jobs).set(values).where(eq(jobs.id, id));
    expect(await read()).toMatchObject({ status: "queued", downloadUrl: null });

    await set({
      status: "completed",
      completedAt: new Date(),
      expiresAt: new Date(Date.now() + 864e5),
      sizeBytes: 12,
      memoryCount: 1,
    });
    const ready = await read();
    expect(ready).toMatchObject({
      status: "completed",
      sizeBytes: 12,
      memoryCount: 1,
      errorMessage: null,
    });
    const url = new URL(ready.downloadUrl);
    expect(url.pathname).toEndWith(
      `/exports/${f.scope.orgId}/${f.scope.workspaceId}/${id}.jsonl`,
    );
    expect(url.searchParams.get("X-Amz-Expires")).toBe("900");

    // Never longer than the file is kept
    await set({ expiresAt: new Date(Date.now() + 60_000) });
    const short = new URL((await read()).downloadUrl).searchParams;
    expect(Number(short.get("X-Amz-Expires"))).toBeLessThanOrEqual(60);

    await set({ expiresAt: new Date(Date.now() - 1000) });
    expect(await read()).toMatchObject({
      status: "expired",
      downloadUrl: null,
    });
    await set({ status: "failed", errorMessage: "Please try again." });
    expect(await read()).toMatchObject({
      status: "failed",
      errorMessage: "Please try again.",
      downloadUrl: null,
    });
  });

  test("are for workspace admins", async () => {
    const elsewhere = { workspace: "other" };
    const { id } = (await start(elsewhere)).json.data;
    const mine = (await start()).json.data.id;
    for (const role of ["viewer", "editor"] as const) {
      await setRole(role);
      expect((await start(elsewhere, f.memberId)).status).toBe(403);
      expect(
        (await f.get(`/exports/${id}`, elsewhere, f.memberId)).status,
      ).toBe(403);
    }
    await setRole("admin");
    expect((await f.get(`/exports/${id}`, elsewhere, f.memberId)).status).toBe(
      200,
    );
    // Of another workspace
    expect(
      (await f.get(`/exports/${mine}`, elsewhere, f.memberId)).status,
    ).toBe(404);
    expect((await f.get("/exports/nope")).status).toBe(400);
    await setRole("viewer");
  });
});

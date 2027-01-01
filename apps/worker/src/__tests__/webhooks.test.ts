import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPublicAddress, WEBHOOK_EVENTS } from "@whimsync/core";
import { db, eq, recordMemoryChanges, schema, sql } from "@whimsync/db";
import { type SendResult, sendWebhook } from "../webhooks/sendWebhook";
import {
  deliverDue,
  MAX_ATTEMPTS,
  pruneDeliveries,
  queueMemoryEvents,
} from "../webhooks/webhookDelivery";
import {
  cleanupWorkerScopes,
  seedWorkerScope,
  type WorkerTestScope,
} from "./testUtils";

const { webhookDeliveries, webhooks } = schema;
let scope: WorkerTestScope;

const own = () => ({ orgId: scope.orgId, workspaceId: scope.workspaceId });
const OK: SendResult = { ok: true, statusCode: 200, error: null };
const BAD: SendResult = { ok: false, statusCode: 500, error: "bad" };

async function addWebhook(values: Partial<typeof webhooks.$inferInsert> = {}) {
  const [row] = await db
    .insert(webhooks)
    .values({
      ...own(),
      url: "https://example.com/hook",
      events: [...WEBHOOK_EVENTS],
      secret: "whsec_test",
      memoryPosition: 0,
      ...values,
    })
    .returning();
  return row;
}

async function addDelivery(
  webhookId: string,
  values: Partial<typeof webhookDeliveries.$inferInsert> = {},
) {
  const [row] = await db
    .insert(webhookDeliveries)
    .values({
      ...own(),
      webhookId,
      type: "ingestion.failed",
      data: { ingestionId: "i" },
      ...values,
    })
    .returning();
  return row;
}

const deliveriesOf = (webhookId: string) =>
  db
    .select()
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.webhookId, webhookId))
    .orderBy(webhookDeliveries.createdAt);
const webhookRow = async (id: string) =>
  (await db.select().from(webhooks).where(eq(webhooks.id, id)))[0];
const makeDue = (id: string) =>
  db
    .update(webhookDeliveries)
    .set({ nextAttemptAt: sql`now()` })
    .where(eq(webhookDeliveries.id, id));

beforeAll(async () => {
  scope = await seedWorkerScope();
});
beforeEach(async () => {
  await db.delete(webhooks);
});
afterAll(() => cleanupWorkerScopes([scope]));

describe("Delivering webhooks", () => {
  test("signs the exact body, with the event id", async () => {
    const webhook = await addWebhook();
    const delivery = await addDelivery(webhook.id);
    const calls: Parameters<typeof sendWebhook>[] = [];
    await deliverDue(async (...call) => {
      calls.push(call);
      return OK;
    });
    expect(calls).toHaveLength(1);
    const [url, body, headers] = calls[0];
    expect(url).toBe(webhook.url);
    expect(JSON.parse(body)).toEqual({
      id: delivery.id,
      type: "ingestion.failed",
      createdAt: delivery.createdAt.toISOString(),
      workspace: "default",
      data: { ingestionId: "i" },
    });
    expect(headers["X-Whimsync-Event-Id"]).toBe(delivery.id);
    // As the docs tell a receiver to do
    const [, time, signature] =
      headers["X-Whimsync-Signature"].match(/^t=(\d+),v1=(\w+)$/) ?? [];
    expect(signature).toBe(
      createHmac("sha256", "whsec_test")
        .update(`${time}.${body}`)
        .digest("hex"),
    );
    expect(Math.abs(Number(time) - Date.now() / 1000)).toBeLessThan(5);

    const [row] = await deliveriesOf(webhook.id);
    expect(row).toMatchObject({ status: "delivered", attempts: 1 });
    expect(await webhookRow(webhook.id)).toMatchObject({
      lastStatusCode: 200,
      lastError: null,
    });
    expect(await deliverDue(async () => OK)).toBe(0);
  });

  test("retries later with the same id, then succeeds", async () => {
    const webhook = await addWebhook();
    const { id } = await addDelivery(webhook.id);
    const seen: string[] = [];
    const answer =
      (result: SendResult) => async (_url: string, body: string) => {
        seen.push(JSON.parse(body).id);
        return result;
      };
    await deliverDue(answer(BAD));
    const [waiting] = await deliveriesOf(webhook.id);
    expect(waiting).toMatchObject({ status: "pending", attempts: 1 });
    const wait = waiting.nextAttemptAt.getTime() - Date.now();
    expect(wait).toBeGreaterThan(20_000);
    expect(wait).toBeLessThan(31_000);
    expect(await deliverDue(answer(OK))).toBe(0);
    await makeDue(id);
    await deliverDue(answer(OK));
    expect(seen).toEqual([id, id]);
    expect((await deliveriesOf(webhook.id))[0].status).toBe("delivered");
  });

  test("disables a webhook when a delivery runs out of attempts and none got through", async () => {
    const webhook = await addWebhook();
    const last = { attempts: MAX_ATTEMPTS - 1 };
    await addDelivery(webhook.id, last);
    const waiting = await addDelivery(webhook.id, {
      nextAttemptAt: new Date(Date.now() + 60_000),
    });
    await deliverDue(async () => BAD);
    expect((await webhookRow(webhook.id)).disabledAt).not.toBeNull();
    expect((await deliveriesOf(webhook.id)).map((d) => d.status)).toEqual([
      "failed",
      "cancelled",
    ]);
    await makeDue(waiting.id);
    expect(await deliverDue(async () => OK)).toBe(0);

    // One that works for other events stays on
    const mixed = await addWebhook();
    await addDelivery(mixed.id, last);
    await db
      .update(webhooks)
      .set({ lastSuccessAt: new Date(Date.now() + 1000) })
      .where(eq(webhooks.id, mixed.id));
    await deliverDue(async () => BAD);
    expect((await webhookRow(mixed.id)).disabledAt).toBeNull();
  });

  test("two workers never send the same delivery, and one webhook cannot take every slot", async () => {
    const busy = await addWebhook();
    const quiet = await addWebhook();
    for (let i = 0; i < 12; i++) await addDelivery(busy.id);
    await addDelivery(quiet.id);
    const sent: string[] = [];
    const send = async (_url: string, body: string) => {
      sent.push(JSON.parse(body).id);
      await Bun.sleep(20);
      return OK;
    };
    const [quietDelivery] = await deliveriesOf(quiet.id);
    await Promise.all([deliverDue(send), deliverDue(send)]);
    expect(sent).toHaveLength(13);
    expect(new Set(sent).size).toBe(13);
    expect(sent.indexOf(quietDelivery.id)).toBeLessThan(11);
  });

  test("prunes deliveries that ended over 30 days ago", async () => {
    const webhook = await addWebhook();
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
    await addDelivery(webhook.id, {
      status: "delivered",
      completedAt: ago(31),
    });
    const recent = await addDelivery(webhook.id, {
      status: "failed",
      completedAt: ago(29),
    });
    const pending = await addDelivery(webhook.id, { createdAt: ago(31) });
    await pruneDeliveries();
    const left = (await deliveriesOf(webhook.id)).map((d) => d.id);
    expect(left.sort()).toEqual([recent.id, pending.id].sort());
  });
});

describe("Memory events", () => {
  const log = (type: "created" | "replaced" | "expired", count = 1) =>
    db.transaction((tx) =>
      recordMemoryChanges(
        tx,
        Array.from({ length: count }, () => ({
          ...own(),
          memoryId: crypto.randomUUID(),
          type,
        })),
      ),
    );
  const typesOf = async (id: string) =>
    (await deliveriesOf(id)).map((d) =>
      (d.data.changes as { type: string }[]).map((c) => c.type),
    );

  test("come from the change log once, in batches, filtered by event", async () => {
    const [{ end }] = await db
      .select({ end: sql<number>`coalesce(max(position), 0)::int` })
      .from(schema.memoryChanges);
    const from = { memoryPosition: end };
    const all = await addWebhook(from);
    const expired = await addWebhook({ ...from, events: ["memory.expired"] });
    const none = await addWebhook({ ...from, events: ["ingestion.failed"] });
    const off = await addWebhook({ ...from, disabledAt: new Date() });
    await log("created", 150);
    await log("expired");

    // Together, as two workers might
    await Promise.all([queueMemoryEvents(), queueMemoryEvents()]);
    await queueMemoryEvents();
    const batches = await typesOf(all.id);
    expect(batches.map((b) => b.length)).toEqual([100, 51]);
    expect(batches.flat().at(-1)).toBe("expired");
    expect(await typesOf(expired.id)).toEqual([["expired"]]);
    expect(await typesOf(none.id)).toEqual([]);
    expect(await typesOf(off.id)).toEqual([]);

    const [first] = await deliveriesOf(expired.id);
    expect(first.type).toBe("memory.changes");
    expect(Object.keys((first.data.changes as object[])[0]).sort()).toEqual([
      "changedAt",
      "memoryId",
      "replacedByMemoryId",
      "type",
    ]);
    await log("replaced");
    await queueMemoryEvents();
    expect((await typesOf(all.id)).at(-1)).toEqual(["replaced"]);
    expect(await typesOf(expired.id)).toHaveLength(1);
  });
});

describe("Addresses", () => {
  test("only public ones are allowed", () => {
    for (const address of [
      "0.0.0.0",
      "10.0.0.1",
      "100.64.0.1",
      "127.0.0.1",
      "169.254.169.254",
      "172.31.255.255",
      "192.168.1.1",
      "198.18.0.1",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "::ffff:8.8.8.8",
      "fe80::1",
      "fd12::1",
      "64:ff9b::7f00:1",
      "2001::1",
      "2002:7f00:1::",
      "not-an-address",
    ]) {
      expect([address, isPublicAddress(address)]).toEqual([address, false]);
    }
    for (const address of [
      "8.8.8.8",
      "172.32.0.1",
      "100.128.0.1",
      "2606:4700::1111",
      "2a00:1450::1",
    ]) {
      expect([address, isPublicAddress(address)]).toEqual([address, true]);
    }
  });

  test("a name that resolves inside is refused, before connecting", async () => {
    const inside = [{ address: "10.0.0.1", family: 4 }];
    const outside = { address: "8.8.8.8", family: 4 };
    for (const addresses of [inside, [outside, ...inside], []]) {
      const result = await sendWebhook(
        "https://example.com",
        "{}",
        {},
        {
          resolve: async () => addresses,
        },
      );
      expect(result).toEqual({
        ok: false,
        statusCode: null,
        error: "The host is not a public address",
      });
    }
    for (const url of ["https://127.0.0.1/", "http://example.com/"]) {
      const { error } = await sendWebhook(url, "{}", {});
      expect(error).toBe("The URL is not allowed");
    }
  });
});

// A real TLS server, for which the certificate is made here
describe.skipIf(!Bun.which("openssl"))("Sending over HTTPS", () => {
  let dir: string;
  let ca: string;
  let server: ReturnType<typeof Bun.serve>;
  let requests: { path: string; host: string | null; body: string }[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "whimsync-webhook-"));
    const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
    await Bun.$`openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout ${key} -out ${cert} -days 1 -subj /CN=hook.example -addext subjectAltName=DNS:hook.example`.quiet();
    ca = await Bun.file(cert).text();
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      tls: { key: Bun.file(key), cert: Bun.file(cert) },
      async fetch(req) {
        const { pathname } = new URL(req.url);
        requests.push({
          path: pathname,
          host: req.headers.get("host"),
          body: await req.text(),
        });
        if (pathname === "/slow") await Bun.sleep(5000);
        if (pathname === "/redirect") {
          return Response.redirect("https://hook.example/other");
        }
        return new Response("ok", { status: pathname === "/500" ? 500 : 200 });
      },
    });
  });
  afterEach(() => {
    requests = [];
  });
  afterAll(async () => {
    server?.stop(true);
    if (dir) await rm(dir, { recursive: true });
  });

  const send = (path: string, options = {}, host = "hook.example") =>
    sendWebhook(
      `https://${host}:${server.port}${path}`,
      '{"a":"é"}',
      {},
      {
        resolve: async () => [{ address: "127.0.0.1", family: 4 }],
        isAllowed: () => true,
        ca,
        ...options,
      },
    );

  test("connects to the checked address under the original name", async () => {
    expect(await send("/hook")).toEqual(OK);
    expect(requests).toEqual([
      {
        path: "/hook",
        host: `hook.example:${server.port}`,
        body: '{"a":"é"}',
      },
    ]);
  });

  test("reports errors, slow receivers and redirects, which it does not follow", async () => {
    expect(await send("/500")).toMatchObject({ ok: false, statusCode: 500 });
    expect(await send("/redirect")).toMatchObject({
      ok: false,
      statusCode: 302,
    });
    expect(requests.map((r) => r.path)).toEqual(["/500", "/redirect"]);
    const slow = await send("/slow", { timeoutMs: 200 });
    expect(slow.error).toBe("Timed out");
    const slowDns = { resolve: () => new Promise(() => {}), timeoutMs: 100 };
    expect((await send("/x", slowDns)).error).toBe("Timed out");
  });

  test("checks the certificate", async () => {
    const failed = { ok: false, error: "The connection failed" };
    expect(await send("/x", { ca: undefined })).toMatchObject(failed);
    expect(await send("/x", {}, "other.example")).toMatchObject(failed);
    expect(requests).toEqual([]);
  });
});

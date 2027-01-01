import { signWebhook } from "@whimsync/core";
import {
  and,
  asc,
  db,
  eq,
  gt,
  inArray,
  isNull,
  schema,
  sql,
} from "@whimsync/db";
import { type SendResult, sendWebhook } from "./sendWebhook";

const { memoryChanges, webhookDeliveries, webhooks, workspaces } = schema;

const MINUTE = 60;
const HOUR = 60 * MINUTE;
/** Seconds to wait after each failed attempt: about a day in all. */
export const RETRY_DELAYS = [
  30,
  2 * MINUTE,
  10 * MINUTE,
  HOUR,
  3 * HOUR,
  6 * HOUR,
  12 * HOUR,
];
export const MAX_ATTEMPTS = RETRY_DELAYS.length + 1;

/** Memory changes in one delivery. */
const CHANGES_PER_DELIVERY = 100;
/** Sent at once, and at most this many to one webhook, so a slow one waits. */
const DELIVERIES_PER_ROUND = 50;
const PER_WEBHOOK = 5;
/** Longer than an attempt takes. A crashed worker's deliveries are due again. */
const LEASE_SECONDS = 60;
const KEEP_DAYS = 30;

const MEMORY_EVENTS = [
  "memory.created",
  "memory.replaced",
  "memory.retracted",
  "memory.expired",
  "memory.deleted",
] as const;

/**
 * Turns new entries of the memory change log into deliveries. Each webhook
 * remembers its position in the log, moved in the same transaction, so nothing
 * is lost or repeated in a crash.
 */
export async function queueMemoryEvents(): Promise<number> {
  const behind = await db
    .select({ id: webhooks.id })
    .from(webhooks)
    .where(
      and(
        isNull(webhooks.disabledAt),
        sql`${webhooks.events} && ${sql.param(`{${MEMORY_EVENTS.join(",")}}`)}::webhook_event[]`,
        sql`EXISTS (SELECT 1 FROM ${memoryChanges} WHERE ${memoryChanges.workspaceId} = ${webhooks.workspaceId} AND ${memoryChanges.position} > ${webhooks.memoryPosition})`,
      ),
    );
  let queued = 0;
  for (const { id } of behind) {
    for (;;) {
      const read = await db.transaction(async (tx) => {
        // Not FOR UPDATE, which the ingestion trigger would have to wait for
        const [webhook] = await tx
          .select()
          .from(webhooks)
          .where(and(eq(webhooks.id, id), isNull(webhooks.disabledAt)))
          .for("no key update", { skipLocked: true });
        if (!webhook) return 0;
        const rows = await tx
          .select()
          .from(memoryChanges)
          .where(
            and(
              eq(memoryChanges.workspaceId, webhook.workspaceId),
              gt(memoryChanges.position, webhook.memoryPosition),
            ),
          )
          .orderBy(asc(memoryChanges.position))
          .limit(CHANGES_PER_DELIVERY);
        const last = rows.at(-1);
        if (!last) return 0;
        const wanted = rows.filter((row) =>
          webhook.events.includes(`memory.${row.type}`),
        );
        if (wanted.length > 0) {
          await tx.insert(webhookDeliveries).values({
            orgId: webhook.orgId,
            workspaceId: webhook.workspaceId,
            webhookId: webhook.id,
            type: "memory.changes",
            data: {
              changes: wanted.map((row) => ({
                memoryId: row.memoryId,
                type: row.type,
                replacedByMemoryId: row.replacedByMemoryId,
                changedAt: row.changedAt,
              })),
            },
          });
          queued++;
        }
        await tx
          .update(webhooks)
          .set({ memoryPosition: last.position })
          .where(eq(webhooks.id, id));
        return rows.length;
      });
      if (read < CHANGES_PER_DELIVERY) break;
    }
  }
  return queued;
}

/** Takes due deliveries, counting the attempt before it is made. */
async function claimDue() {
  const claimed = await db
    .update(webhookDeliveries)
    .set({
      attempts: sql`${webhookDeliveries.attempts} + 1`,
      nextAttemptAt: sql`now() + make_interval(secs => ${LEASE_SECONDS})`,
    })
    .where(
      sql`${webhookDeliveries.id} IN (
        SELECT due.id FROM ${webhooks} w CROSS JOIN LATERAL (
          SELECT d.id FROM ${webhookDeliveries} d
          WHERE d.webhook_id = w.id AND d.status = 'pending' AND d.next_attempt_at <= now()
          ORDER BY d.created_at LIMIT ${PER_WEBHOOK}
          FOR UPDATE SKIP LOCKED) due
        WHERE w.disabled_at IS NULL
        ORDER BY w.last_delivery_at NULLS FIRST
        LIMIT ${DELIVERIES_PER_ROUND})`,
    )
    .returning({ id: webhookDeliveries.id });
  if (claimed.length === 0) return [];
  // Joined, so one whose webhook was deleted since is not sent
  return db
    .select({
      delivery: webhookDeliveries,
      url: webhooks.url,
      secret: webhooks.secret,
      workspace: workspaces.slug,
    })
    .from(webhookDeliveries)
    .innerJoin(webhooks, eq(webhooks.id, webhookDeliveries.webhookId))
    .innerJoin(workspaces, eq(workspaces.id, webhookDeliveries.workspaceId))
    .where(
      inArray(
        webhookDeliveries.id,
        claimed.map((row) => row.id),
      ),
    );
}

type Delivery = typeof webhookDeliveries.$inferSelect;

async function recordResult(delivery: Delivery, result: SendResult) {
  await db.transaction(async (tx) => {
    const [webhook] = await tx
      .update(webhooks)
      .set({
        lastDeliveryAt: sql`now()`,
        lastStatusCode: result.statusCode,
        lastError: result.error,
        ...(result.ok ? { lastSuccessAt: sql`now()` } : {}),
      })
      .where(eq(webhooks.id, delivery.webhookId))
      .returning();
    if (!webhook) return;

    const thisDelivery = eq(webhookDeliveries.id, delivery.id);
    const delay = RETRY_DELAYS[delivery.attempts - 1];
    if (!result.ok && delay !== undefined) {
      await tx
        .update(webhookDeliveries)
        .set({ nextAttemptAt: sql`now() + make_interval(secs => ${delay})` })
        .where(thisDelivery);
      return;
    }
    await tx
      .update(webhookDeliveries)
      .set({
        status: result.ok ? "delivered" : "failed",
        completedAt: sql`now()`,
      })
      .where(thisDelivery);

    // Out of attempts, and nothing else got through in all that time
    const { lastSuccessAt, disabledAt } = webhook;
    if (
      !result.ok &&
      !disabledAt &&
      (!lastSuccessAt || lastSuccessAt < delivery.createdAt)
    ) {
      await tx
        .update(webhooks)
        .set({ disabledAt: sql`now()` })
        .where(eq(webhooks.id, webhook.id));
      await tx
        .update(webhookDeliveries)
        .set({ status: "cancelled", completedAt: sql`now()` })
        .where(
          and(
            eq(webhookDeliveries.webhookId, webhook.id),
            eq(webhookDeliveries.status, "pending"),
          ),
        );
      console.warn(
        `[Webhooks] Disabled ${webhook.id}: deliveries kept failing`,
      );
    }
  });
}

/** Sends every due delivery, in rounds, for at most `budgetMs`. */
export async function deliverDue(
  send: typeof sendWebhook = sendWebhook,
  budgetMs = 60_000,
): Promise<number> {
  const deadline = Date.now() + budgetMs;
  let sent = 0;
  while (Date.now() < deadline) {
    const due = await claimDue();
    if (due.length === 0) break;
    await Promise.all(
      due.map(async ({ delivery, url, secret, workspace }) => {
        const body = JSON.stringify({
          id: delivery.id,
          type: delivery.type,
          createdAt: delivery.createdAt,
          workspace,
          data: delivery.data,
        });
        const timestamp = Math.floor(Date.now() / 1000);
        const result = await send(url, body, {
          "User-Agent": "Whimsync-Webhooks/1",
          "X-Whimsync-Event-Id": delivery.id,
          "X-Whimsync-Signature": signWebhook(secret, timestamp, body),
        });
        await recordResult(delivery, result);
      }),
    );
    sent += due.length;
  }
  return sent;
}

/** Deletes deliveries that ended long ago. */
export async function pruneDeliveries(): Promise<void> {
  await db
    .delete(webhookDeliveries)
    .where(
      sql`${webhookDeliveries.completedAt} < now() - make_interval(days => ${KEEP_DAYS})`,
    );
}

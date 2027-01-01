import { randomBytes } from "node:crypto";
import type { WebhookEvent } from "@whimsync/core";
import { and, db, desc, eq, schema, sql } from "@whimsync/db";
import { ConflictError, NotFoundError } from "../lib/errors";
import type { WorkspaceScope } from "../types";

const { memoryChanges, webhooks, workspaces } = schema;

const MAX_WEBHOOKS = 10;

/** Without the secret, which is only returned on creation. */
function present(row: typeof webhooks.$inferSelect) {
  return {
    id: row.id,
    url: row.url,
    events: row.events,
    enabled: row.disabledAt === null,
    disabledAt: row.disabledAt,
    createdAt: row.createdAt,
    lastDelivery: row.lastDeliveryAt && {
      at: row.lastDeliveryAt,
      succeeded: row.lastError === null,
      statusCode: row.lastStatusCode,
      error: row.lastError,
    },
  };
}

export class WebhookService {
  /** Registers a webhook. It gets the events from now on. */
  async create(
    scope: WorkspaceScope & { userId: string },
    { url, events }: { url: string; events: WebhookEvent[] },
  ) {
    const { orgId, workspaceId, userId } = scope;
    const [row] = await db.transaction(async (tx) => {
      // One creation at a time, so that concurrent ones cannot pass the limit
      await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId))
        .for("no key update");
      const existing = await tx.$count(
        webhooks,
        eq(webhooks.workspaceId, workspaceId),
      );
      if (existing >= MAX_WEBHOOKS) {
        throw new ConflictError(
          `A workspace can have at most ${MAX_WEBHOOKS} webhooks.`,
        );
      }
      return tx
        .insert(webhooks)
        .values({
          orgId,
          workspaceId,
          createdByUserId: userId,
          url,
          events,
          secret: `whsec_${randomBytes(32).toString("base64url")}`,
          memoryPosition: sql`(SELECT coalesce(max(c.position), 0) FROM ${memoryChanges} c WHERE c.workspace_id = ${workspaceId})`,
        })
        .returning();
    });
    return { ...present(row), secret: row.secret };
  }

  async list({ workspaceId }: WorkspaceScope) {
    const rows = await db
      .select()
      .from(webhooks)
      .where(eq(webhooks.workspaceId, workspaceId))
      .orderBy(desc(webhooks.createdAt), desc(webhooks.id));
    return rows.map(present);
  }

  /** Deletes a webhook with its secret and all its deliveries. */
  async delete({ workspaceId }: WorkspaceScope, id: string) {
    const deleted = await db
      .delete(webhooks)
      .where(and(eq(webhooks.id, id), eq(webhooks.workspaceId, workspaceId)))
      .returning({ id: webhooks.id });
    if (deleted.length === 0) throw new NotFoundError("Webhook");
  }
}

export const webhookService = new WebhookService();

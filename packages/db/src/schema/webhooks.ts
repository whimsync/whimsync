import { sql } from "drizzle-orm";
import {
  bigint,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "./auth";
import { webhookDeliveryStatusEnum, webhookEventEnum } from "./enums";
import { workspaces } from "./orgs";

// ==========================================
// 5. Webhooks
// ==========================================

/** URLs to notify about events of a workspace. */
export const webhooks = pgTable(
  "webhooks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    url: text("url").notNull(),
    events: webhookEventEnum("events").array().notNull(),
    // Signs requests, so it must be readable. Only shown when created.
    secret: text("secret").notNull(),
    // Up to where `memory_changes` was turned into deliveries
    memoryPosition: bigint("memory_position", { mode: "number" }).notNull(),
    // Set when deliveries kept failing. It then gets no more events.
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    lastDeliveryAt: timestamp("last_delivery_at", { withTimezone: true }),
    // Null when the last delivery succeeded
    lastError: text("last_error"),
    lastStatusCode: integer("last_status_code"),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    // Target of webhook_deliveries' (webhook_id, workspace_id) composite FK
    unique("webhooks_id_ws_key").on(table.id, table.workspaceId),
    index("webhooks_workspace_idx").on(table.workspaceId, table.createdAt),
    foreignKey({
      name: "fk_webhooks_workspace",
      columns: [table.workspaceId, table.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete("cascade"),
  ],
);

/**
 * One event for one webhook, sent until it is accepted. Ingestion events are
 * written by the `ingestion_webhook_events` trigger, in the transaction that
 * changes the ingestion, whichever service does it. Memory events are taken
 * from `memory_changes` by the worker.
 */
export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    // Also the event id that receivers see
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    webhookId: uuid("webhook_id").notNull(),
    type: text("type").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull(),
    status: webhookDeliveryStatusEnum("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    index("webhook_deliveries_webhook_idx").on(table.webhookId),
    index("webhook_deliveries_pending_idx")
      .on(table.webhookId, table.createdAt)
      .where(sql`${table.status} = 'pending'`),
    index("webhook_deliveries_completed_idx").on(table.completedAt),
    foreignKey({
      name: "fk_webhook_deliveries_webhook",
      columns: [table.webhookId, table.workspaceId],
      foreignColumns: [webhooks.id, webhooks.workspaceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "fk_webhook_deliveries_workspace",
      columns: [table.workspaceId, table.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete("cascade"),
  ],
);

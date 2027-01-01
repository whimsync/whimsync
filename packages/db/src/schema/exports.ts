import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "./auth";
import { exportStatusEnum } from "./enums";
import { workspaces } from "./orgs";

// ==========================================
// 6. Exports
// ==========================================

/**
 * Files with the memories of a workspace. The file is in object storage under
 * `exports/` until `expires_at`, and is deleted when its row is gone.
 */
export const exports = pgTable(
  "exports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    status: exportStatusEnum("status").notNull().default("queued"),
    // Also replaced, retracted and expired memories
    includeInactive: boolean("include_inactive").notNull().default(false),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    memoryCount: integer("memory_count"),
    // Shown to users, so never the text of an exception
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (table) => [
    // One at a time per workspace
    uniqueIndex("exports_unfinished_unique")
      .on(table.workspaceId)
      .where(sql`${table.status} IN ('queued', 'running')`),
    index("exports_created_idx").on(table.createdAt),
    foreignKey({
      name: "fk_exports_workspace",
      columns: [table.workspaceId, table.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete("cascade"),
  ],
);

import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "./auth";
import {
  dreamingModeEnum,
  dreamingStatusEnum,
  ingestionOperationEnum,
  ingestionStatusEnum,
  parsingTierEnum,
  sourceTypeEnum,
  taskTypeEnum,
} from "./enums";
import { workspaces } from "./orgs";

// ==========================================
// 2. Sources & Ingestion Pipeline
// ==========================================

/**
 * Persistent logical container within a workspace (a file, a note, or an
 * ongoing chat session). Re-ingesting with the same `id` or
 * `(workspace_id, custom_id)` appends to or replaces this source. Deleting a
 * source cascades to its ingestions, chunks, claims and evidence.
 */
export const sources = pgTable(
  "sources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    // Optional caller-supplied ID unique within the workspace
    customId: text("custom_id"),
    // Null for API-key/headless jobs or after the author is deleted
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),

    title: text("title"),
    summary: text("summary"),
    // Source-level metadata, propagated onto extracted memory_claims.metadata
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    // `taskType` of the latest ingestion
    taskType: taskTypeEnum("task_type").notNull().default("memory"),
    // SHA-256 of the source's normalized concatenated content, for
    // whole-source append deduplication. Null after an append: it is worked
    // out again only when needed
    contentHash: text("content_hash"),
    // Length of the text `content_hash` covers, so an append only reads it
    // back when it could be a duplicate
    contentLength: integer("content_length"),
    // Last time an ingestion of this source finished indexing (debounce telemetry)
    lastIngestedAt: timestamp("last_ingested_at", { withTimezone: true }),

    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique("sources_id_ws_key").on(table.id, table.workspaceId),
    index("sources_scope_updated_idx").on(
      table.orgId,
      table.workspaceId,
      table.updatedAt,
    ),
    index("sources_created_by_idx").on(table.createdByUserId),
    index("sources_metadata_gin_idx").using(
      "gin",
      table.metadata.op("jsonb_path_ops"),
    ),
    uniqueIndex("sources_ws_custom_id_idx")
      .on(table.workspaceId, table.customId)
      .where(sql`${table.customId} IS NOT NULL`),
    foreignKey({
      name: "fk_sources_workspace",
      columns: [table.workspaceId, table.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete("cascade"),
  ],
);

/** A single create, append or replace run against a source. */
export const ingestions = pgTable(
  "ingestions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sourceId: uuid("source_id").notNull(),
    orgId: uuid("org_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),

    operation: ingestionOperationEnum("operation").notNull().default("create"),
    memorySummary: text("memory_summary"),
    memoryContentType: text("memory_content_type"),
    sourceType: sourceTypeEnum("source_type").notNull(),
    // Populated only when source_type = inline_text
    rawText: text("raw_text"),

    // File metadata (null for inline_text)
    fileName: text("file_name"),
    mimeType: text("mime_type"),
    fileSizeBytes: bigint("file_size_bytes", { mode: "number" }),
    // SHA-256 hex digest of the raw uploaded bytes
    fileHash: text("file_hash"),

    // Object storage artifact keys (S3 / MinIO)
    rawStorageKey: text("raw_storage_key"),
    convertedPdfStorageKey: text("converted_pdf_storage_key"),
    markdownStorageKey: text("markdown_storage_key"),

    status: ingestionStatusEnum("status").notNull().default("queued"),
    taskType: taskTypeEnum("task_type").notNull().default("memory"),
    dreaming: dreamingModeEnum("dreaming").notNull().default("dynamic"),
    // Stage 4 consolidation; `status` tracks indexing readiness only
    dreamingStatus: dreamingStatusEnum("dreaming_status")
      .notNull()
      .default("pending"),
    // Parser tier for binary documents; null for text/inline sources
    parsingTier: parsingTierEnum("parsing_tier"),
    // Internal parser telemetry written by apps/extractor
    parseMetadata: jsonb("parse_metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    errorMessage: text("error_message"),

    totalChunks: integer("total_chunks").notNull().default(0),
    processedChunks: integer("processed_chunks").notNull().default(0),
    failedChunks: integer("failed_chunks").notNull().default(0),
    // Set when an append completed as a repeat of the source's content: the
    // ingestions whose content it matched. Null for every other ingestion,
    // including empty appends.
    repeatedIngestionIds: uuid("repeated_ingestion_ids").array(),

    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    // Set when the ingestion reaches completed or failed
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    // Target of ingestion_chunks' (ingestion_id, source_id) composite FK
    unique("ingestions_id_source_key").on(table.id, table.sourceId),
    index("ingestions_source_created_idx").on(table.sourceId, table.createdAt),
    index("ingestions_scope_status_created_idx").on(
      table.orgId,
      table.workspaceId,
      table.status,
      table.createdAt,
    ),
    // Parse-cache lookup: reuse Stage 2 artifacts for identical bytes
    index("ingestions_ws_file_hash_cache_idx").on(
      table.workspaceId,
      table.fileHash,
    ),
    index("ingestions_created_by_idx").on(table.createdByUserId),
    // No duplicate upload within one source; failed runs may be retried, and
    // a file may be parsed again at another tier
    uniqueIndex("ingestions_source_file_hash_untiered_idx")
      .on(table.sourceId, table.fileHash)
      .where(
        sql`${table.fileHash} IS NOT NULL AND ${table.parsingTier} IS NULL AND ${table.status} <> 'failed'`,
      ),
    uniqueIndex("ingestions_source_file_hash_tier_idx")
      .on(table.sourceId, table.fileHash, table.parsingTier)
      .where(
        sql`${table.fileHash} IS NOT NULL AND ${table.parsingTier} IS NOT NULL AND ${table.status} <> 'failed'`,
      ),
    foreignKey({
      name: "fk_ingestion_source",
      columns: [table.sourceId, table.workspaceId],
      foreignColumns: [sources.id, sources.workspaceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "fk_ingestion_workspace",
      columns: [table.workspaceId, table.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete("cascade"),
    check(
      "ingestions_chunk_counts_check",
      sql`${table.totalChunks} >= 0 AND ${table.processedChunks} >= 0 AND ${table.failedChunks} >= 0`,
    ),
    check(
      "ingestions_payload_check",
      sql`(${table.sourceType} = 'inline_text' AND ${table.rawText} IS NOT NULL AND ${table.rawStorageKey} IS NULL) OR (${table.sourceType} IN ('binary_document', 'text_file') AND ${table.rawStorageKey} IS NOT NULL AND ${table.rawText} IS NULL)`,
    ),
  ],
);

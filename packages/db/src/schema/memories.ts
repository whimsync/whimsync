import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";
import {
  chunkDreamStatusEnum,
  chunkStatusEnum,
  claimKindEnum,
  claimStatusEnum,
  droppedClaimReasonEnum,
  memoryChangeTypeEnum,
  memoryRelationEnum,
  taskTypeEnum,
} from "./enums";
import { workspaces } from "./orgs";
import { ingestions, sources } from "./sources";

// ==========================================
// 3. Memory Graph & Evidence
// ==========================================

/** Embedding dimensions for Gemini embedding models. */
export const EMBEDDING_DIMENSIONS = 768;

/**
 * Raw input text chunks of a source (formerly episodes), indexed for RAG.
 * `ingestion_chunks` records which ingestion contributed which slice.
 */
export const chunks = pgTable(
  "chunks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sourceId: uuid("source_id").notNull(),

    chunkIndex: integer("chunk_index").notNull(),
    chunkStartOffset: integer("chunk_start_offset").notNull().default(0),
    chunkEndOffset: integer("chunk_end_offset").notNull(),
    // True when the chunker could not locate the chunk's exact text in the
    // source (e.g. reformatted code/JSON) and estimated its span
    offsetsApproximate: boolean("offsets_approximate").notNull().default(false),
    rawText: text("raw_text").notNull(),
    headingPath: text("heading_path"),
    status: chunkStatusEnum("status").notNull().default("pending"),
    errorMessage: text("error_message"),
    // Indexed at chunking time for semantic chunk recall
    embedding: vector("embedding", { dimensions: EMBEDDING_DIMENSIONS }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique("chunks_source_chunk_key").on(table.sourceId, table.chunkIndex),
    // Target of ingestion_chunks' (chunk_id, source_id) composite FK
    unique("chunks_id_source_key").on(table.id, table.sourceId),
    index("chunks_source_created_idx").on(table.sourceId, table.createdAt),
    index("chunks_scope_status_idx").on(
      table.orgId,
      table.workspaceId,
      table.status,
    ),
    index("chunks_embedding_hnsw_idx")
      .using("hnsw", table.embedding.op("vector_cosine_ops"))
      .where(sql`${table.embedding} IS NOT NULL`),
    foreignKey({
      name: "fk_chunks_source",
      columns: [table.sourceId, table.workspaceId],
      foreignColumns: [sources.id, sources.workspaceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "fk_chunks_workspace",
      columns: [table.workspaceId, table.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete("cascade"),
    check(
      "chunks_offsets_check",
      sql`${table.chunkIndex} >= 0 AND ${table.chunkStartOffset} >= 0 AND ${table.chunkEndOffset} >= ${table.chunkStartOffset}`,
    ),
  ],
);

/**
 * The slice of a chunk that one ingestion contributed, with its Stage 4 state.
 * A chunk can hold slices of several ingestions, of different task types.
 */
export const ingestionChunks = pgTable(
  "ingestion_chunks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sourceId: uuid("source_id").notNull(),
    ingestionId: uuid("ingestion_id").notNull(),
    chunkId: uuid("chunk_id").notNull(),
    // Half-open range [start, end) of `chunks.raw_text`, in JavaScript string
    // indices. Unlike `chunks.chunk_start_offset`, not a document position.
    chunkStartOffset: integer("chunk_start_offset").notNull(),
    chunkEndOffset: integer("chunk_end_offset").notNull(),
    taskType: taskTypeEnum("task_type").notNull(),
    dreamStatus: chunkDreamStatusEnum("dream_status").notNull(),
    // Stage 4a noise-filter score (null: not scored or filter failed open)
    dreamScore: real("dream_score"),
    // When the slice last became `pending` (start of its max-wait window)
    dreamPendingAt: timestamp("dream_pending_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique("ingestion_chunks_ingestion_chunk_key").on(
      table.ingestionId,
      table.chunkId,
    ),
    // Target of dropped_claims' (ingestion_chunk_id, source_id) composite FK
    unique("ingestion_chunks_id_source_key").on(table.id, table.sourceId),
    index("ingestion_chunks_chunk_idx").on(table.chunkId),
    // Consolidation claims a source's pending slices
    index("ingestion_chunks_source_dream_status_idx").on(
      table.sourceId,
      table.dreamStatus,
    ),
    foreignKey({
      name: "fk_ingestion_chunks_ingestion",
      columns: [table.ingestionId, table.sourceId],
      foreignColumns: [ingestions.id, ingestions.sourceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "fk_ingestion_chunks_chunk",
      columns: [table.chunkId, table.sourceId],
      foreignColumns: [chunks.id, chunks.sourceId],
    }).onDelete("cascade"),
    check(
      "ingestion_chunks_offsets_check",
      sql`${table.chunkStartOffset} >= 0 AND ${table.chunkEndOffset} >= ${table.chunkStartOffset}`,
    ),
  ],
);

/** Extracted atomic facts, preferences, decisions and goals owned by a source. */
export const memoryClaims = pgTable(
  "memory_claims",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    // Owning source; deleting the source removes its claims
    sourceId: uuid("source_id").notNull(),

    content: text("content").notNull(),
    kind: claimKindEnum("kind").notNull(),
    status: claimStatusEnum("status").notNull().default("pending_review"),
    retractionReason: text("retraction_reason"),
    confidence: real("confidence").notNull().default(1.0),
    categories: text("categories").array(),
    // Propagated from sources.metadata for join-free retrieval filtering
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    embedding: vector("embedding", { dimensions: EMBEDDING_DIMENSIONS }),
    // Written by a user to correct another claim, so no source text supports it
    isUserCorrection: boolean("is_user_correction").notNull().default(false),

    // Real-world occurrence time, when the source text states one
    occurredAt: timestamp("occurred_at", { withTimezone: true }),
    // Temporary claims stop being retrievable after this time
    forgetAfter: timestamp("forget_after", { withTimezone: true }),
    recordedAt: timestamp("recorded_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    // Target of same-workspace composite FKs from relationship tables
    unique("memory_claims_id_ws_key").on(table.id, table.workspaceId),
    index("memory_claims_scope_status_recorded_idx").on(
      table.orgId,
      table.workspaceId,
      table.status,
      table.recordedAt,
    ),
    index("memory_claims_due_idx")
      .on(table.forgetAfter, table.id)
      .where(
        sql`${table.status} = 'active' AND ${table.forgetAfter} IS NOT NULL`,
      ),
    index("memory_claims_source_idx").on(table.sourceId),
    index("memory_claims_metadata_gin_idx").using(
      "gin",
      table.metadata.op("jsonb_path_ops"),
    ),
    index("memory_claims_content_fts_idx").using(
      "gin",
      sql`to_tsvector('english', ${table.content})`,
    ),
    index("memory_claims_embedding_hnsw_idx")
      .using("hnsw", table.embedding.op("vector_cosine_ops"))
      .where(
        sql`${table.status} = 'active' AND ${table.embedding} IS NOT NULL`,
      ),
    foreignKey({
      name: "fk_claims_source",
      columns: [table.sourceId, table.workspaceId],
      foreignColumns: [sources.id, sources.workspaceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "fk_claims_workspace",
      columns: [table.workspaceId, table.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete("cascade"),
    check(
      "memory_claims_confidence_check",
      sql`${table.confidence} >= 0.0 AND ${table.confidence} <= 1.0`,
    ),
  ],
);

/** Bitemporal semantic edges between claims of the same workspace. */
export const memoryRelationships = pgTable(
  "memory_relationships",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sourceClaimId: uuid("source_claim_id").notNull(),
    targetClaimId: uuid("target_claim_id").notNull(),
    relation: memoryRelationEnum("relation").notNull(),
    confidence: real("confidence").notNull().default(1.0),
    reason: text("reason"),

    validAt: timestamp("valid_at", { withTimezone: true }),
    invalidAt: timestamp("invalid_at", { withTimezone: true }),
    txCreatedAt: timestamp("tx_created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    txExpiredAt: timestamp("tx_expired_at", { withTimezone: true }),
  },
  (table) => [
    index("memory_rel_source_idx").on(table.sourceClaimId),
    index("memory_rel_target_idx").on(table.targetClaimId),
    index("memory_rel_scope_relation_idx").on(
      table.orgId,
      table.workspaceId,
      table.relation,
    ),
    // No duplicate active edges
    uniqueIndex("memory_rel_active_pair_idx")
      .on(table.sourceClaimId, table.targetClaimId, table.relation)
      .where(sql`${table.txExpiredAt} IS NULL`),
    foreignKey({
      name: "fk_memory_rel_workspace",
      columns: [table.workspaceId, table.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete("cascade"),
    foreignKey({
      name: "fk_memory_rel_source",
      columns: [table.sourceClaimId, table.workspaceId],
      foreignColumns: [memoryClaims.id, memoryClaims.workspaceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "fk_memory_rel_target",
      columns: [table.targetClaimId, table.workspaceId],
      foreignColumns: [memoryClaims.id, memoryClaims.workspaceId],
    }).onDelete("cascade"),
    check(
      "memory_rel_no_self_loop_check",
      sql`${table.sourceClaimId} <> ${table.targetClaimId}`,
    ),
    check(
      "memory_rel_confidence_check",
      sql`${table.confidence} >= 0.0 AND ${table.confidence} <= 1.0`,
    ),
    check(
      "memory_rel_valid_interval_check",
      sql`${table.invalidAt} IS NULL OR ${table.validAt} IS NULL OR ${table.invalidAt} >= ${table.validAt}`,
    ),
    check(
      "memory_rel_tx_interval_check",
      sql`${table.txExpiredAt} IS NULL OR ${table.txExpiredAt} >= ${table.txCreatedAt}`,
    ),
  ],
);

/**
 * Memories the model proposed that were not saved, kept only to explain an
 * ingestion. Never search them: nothing in the source supports them.
 */
export const droppedClaims = pgTable(
  "dropped_claims",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sourceId: uuid("source_id").notNull(),
    ingestionId: uuid("ingestion_id").notNull(),
    // Null when the model did not name a slice it was given
    ingestionChunkId: uuid("ingestion_chunk_id"),
    content: text("content").notNull(),
    kind: claimKindEnum("kind").notNull(),
    reason: droppedClaimReasonEnum("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("dropped_claims_ingestion_idx").on(table.ingestionId),
    index("dropped_claims_slice_idx").on(table.ingestionChunkId),
    foreignKey({
      name: "fk_dropped_claims_ingestion",
      columns: [table.ingestionId, table.sourceId],
      foreignColumns: [ingestions.id, ingestions.sourceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "fk_dropped_claims_slice",
      columns: [table.ingestionChunkId, table.sourceId],
      foreignColumns: [ingestionChunks.id, ingestionChunks.sourceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "fk_dropped_claims_source",
      columns: [table.sourceId, table.workspaceId],
      foreignColumns: [sources.id, sources.workspaceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "fk_dropped_claims_workspace",
      columns: [table.workspaceId, table.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete("cascade"),
  ],
);

/**
 * Log of what happened to memories, read by position. Write it only through
 * `recordMemoryChanges`. It holds ids only, without a foreign key to the
 * memory, so an entry outlives a deleted memory but none of its content.
 */
export const memoryChanges = pgTable(
  "memory_changes",
  {
    position: bigint("position", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    orgId: uuid("org_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    memoryId: uuid("memory_id").notNull(),
    type: memoryChangeTypeEnum("type").notNull(),
    // The new version, for `replaced`
    replacedByMemoryId: uuid("replaced_by_memory_id"),
    // Not `now()`, which is when the transaction began
    changedAt: timestamp("changed_at", { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    index("memory_changes_workspace_position_idx").on(
      table.workspaceId,
      table.position,
    ),
    index("memory_changes_changed_at_idx").on(table.changedAt),
    foreignKey({
      name: "fk_memory_changes_workspace",
      columns: [table.workspaceId, table.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete("cascade"),
  ],
);

export interface BoundingBox {
  page: number;
  l: number;
  t: number;
  r: number;
  b: number;
}

/** Character-offset and bounding-box citations linking claims to chunks. */
export const evidence = pgTable(
  "evidence",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    claimId: uuid("claim_id")
      .notNull()
      .references(() => memoryClaims.id, { onDelete: "cascade" }),
    chunkId: uuid("chunk_id")
      .notNull()
      .references(() => chunks.id, { onDelete: "cascade" }),
    startOffset: integer("start_offset"),
    endOffset: integer("end_offset"),
    excerpt: text("excerpt").notNull(),
    bboxes: jsonb("bboxes").$type<BoundingBox[] | null>(),
    confidence: real("confidence").notNull().default(1.0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("evidence_claim_id_idx").on(table.claimId),
    index("evidence_chunk_id_idx").on(table.chunkId),
    check(
      "evidence_confidence_check",
      sql`${table.confidence} >= 0.0 AND ${table.confidence} <= 1.0`,
    ),
    check(
      "evidence_offsets_check",
      sql`(${table.startOffset} IS NULL AND ${table.endOffset} IS NULL) OR (${table.startOffset} >= 0 AND ${table.endOffset} >= ${table.startOffset})`,
    ),
  ],
);

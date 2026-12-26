import { pgEnum } from "drizzle-orm/pg-core";

// ==========================================
// Postgres enums (see docs/schema.dbml)
// ==========================================

export const orgRoleEnum = pgEnum("org_role", ["owner", "admin", "member"]);

export const workspaceRoleEnum = pgEnum("workspace_role", [
  "viewer",
  "editor",
  "admin",
]);

export const ingestionOperationEnum = pgEnum("ingestion_operation", [
  "create",
  "append",
  "replace",
]);

export const sourceTypeEnum = pgEnum("source_type", [
  "binary_document",
  "text_file",
  "inline_text",
]);

export const parsingTierEnum = pgEnum("parsing_tier", ["balanced", "max"]);

export const dreamingModeEnum = pgEnum("dreaming_mode", ["dynamic", "instant"]);

// `only_rag` stops after chunk indexing; `memory` also dreams claims
export const taskTypeEnum = pgEnum("task_type", ["memory", "only_rag"]);

// Background consolidation, independent of indexing readiness (`status`)
export const dreamingStatusEnum = pgEnum("dreaming_status", [
  "pending",
  "queued",
  "dreaming",
  "completed",
  "skipped",
  "failed",
]);

export const chunkDreamStatusEnum = pgEnum("chunk_dream_status", [
  "pending",
  "queued",
  "filtered",
  "consolidated",
  "skipped",
  "failed",
]);

export const ingestionStatusEnum = pgEnum("ingestion_status", [
  "queued",
  "parsing",
  "chunking",
  "indexing",
  "completed",
  "failed",
]);

export const chunkStatusEnum = pgEnum("chunk_status", [
  "pending",
  "completed",
  "failed",
]);

export const claimKindEnum = pgEnum("claim_kind", [
  "fact",
  "preference",
  "decision",
  "goal",
]);

export const claimStatusEnum = pgEnum("claim_status", [
  "pending_review",
  "active",
  "superseded",
  "retracted",
  "expired",
]);

export const memoryRelationEnum = pgEnum("memory_relation", [
  "UPDATES",
  "CONTRADICTS",
  "DERIVES",
]);

export type OrgRole = (typeof orgRoleEnum.enumValues)[number];
export type WorkspaceRole = (typeof workspaceRoleEnum.enumValues)[number];
export type IngestionStatus = (typeof ingestionStatusEnum.enumValues)[number];
export type TaskType = (typeof taskTypeEnum.enumValues)[number];
export type DreamingStatus = (typeof dreamingStatusEnum.enumValues)[number];
export type ChunkDreamStatus = (typeof chunkDreamStatusEnum.enumValues)[number];
export type ClaimKind = (typeof claimKindEnum.enumValues)[number];
export type MemoryRelation = (typeof memoryRelationEnum.enumValues)[number];

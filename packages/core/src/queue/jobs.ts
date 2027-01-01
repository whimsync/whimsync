/**
 * Scope carried by every pipeline job. All IDs are database UUIDs:
 * `orgId` -> orgs.id, `workspaceId` -> workspaces.id, `sourceId` -> sources.id,
 * `ingestionId` -> ingestions.id.
 */
export interface IngestionJobScope {
  orgId: string;
  workspaceId: string;
  sourceId: string;
  ingestionId: string;
}

export interface DocumentParsingJobData extends IngestionJobScope {
  storageKey: string;
  fileName: string;
  fileExtension: string;
  tier?: "balanced" | "max" | null;
}

export interface ChunkingJobData extends IngestionJobScope {
  sourceType: "text_file" | "inline_text";
  storageKey?: string;
  pdfStorageKey?: string;
  rawTextInline?: string;
  fileName?: string;
  fileExtension?: string;
  /**
   * The API already inserted this ingestion's chunks (inline fast path): skip
   * splitting and only embed, index and schedule dreaming.
   */
  preChunked?: boolean;
  // Ingestion of identical bytes whose chunks and embeddings can be reused
  cachedIngestionId?: string;
  // The ingestion is already indexed as `only_rag`: only make it dreamable
  upgradeToMemory?: boolean;
}

export interface CitationBBoxJobData {
  orgId: string;
  workspaceId: string;
  ingestionId: string;
  pdfStorageKey: string;
}

/**
 * One consolidation (dreaming) run over every `pending` chunk of a source.
 * `dynamic` jobs are debounced per source with
 * `jobId = consolidationJobId(workspaceId, sourceId)`; `instant` jobs run now.
 */
export interface ConsolidationJobData {
  orgId: string;
  workspaceId: string;
  sourceId: string;
  mode: "dynamic" | "instant";
  // Ingestion that triggered the run (telemetry only; the run covers the source)
  ingestionId?: string;
}

/** Debounce key of a source's dynamic consolidation job. */
export const consolidationJobId = (workspaceId: string, sourceId: string) =>
  `dream:${workspaceId}:${sourceId}`;

/** Writes the file of an `exports` row. */
export interface ExportJobData {
  exportId: string;
}

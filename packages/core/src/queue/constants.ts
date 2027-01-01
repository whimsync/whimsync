export const DOCUMENT_PARSING_QUEUE = "document-parsing";
export const CHUNKING_QUEUE = "chunking";
/** Stage 4 dreaming: filter, retrieve and consolidate a source's pending chunks. */
export const CONSOLIDATION_QUEUE = "consolidation";
export const CITATION_BBOX_QUEUE = "citation-bbox";
export const STORAGE_SWEEP_QUEUE = "storage-sweep";
export const WEBHOOK_QUEUE = "webhooks";
export const EXPORT_QUEUE = "exports";

/**
 * Retry and retention settings of every pipeline job, whichever service enqueues
 * it. apps/extractor mirrors them in `src/schemas/queue_jobs.py`.
 */
export const PIPELINE_JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: "exponential", delay: 2000 },
  removeOnComplete: { age: 86400, count: 1000 },
  removeOnFail: { age: 604800 },
};

export const MAX_FILE_SIZE_BYTES = 15 * 1024 * 1024; // 15 MB
export const MAX_FILES_PER_REQUEST = 10;
export const MAX_TOTAL_BYTES = MAX_FILES_PER_REQUEST * MAX_FILE_SIZE_BYTES; // 150 MB
export const BINARY_EXTENSIONS: Record<string, string[]> = {
  ".pdf": ["application/pdf"],
  ".docx": [
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ],
  ".pptx": [
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ],
};

export const BLOCKED_EXTENSIONS = new Set([
  ".exe",
  ".dll",
  ".so",
  ".bin",
  ".dmg",
  ".app",
  ".msi",
  ".zip",
  ".tar",
  ".gz",
  ".rar",
  ".7z",
  ".mp4",
  ".mov",
  ".mp3",
  ".wav",
]);

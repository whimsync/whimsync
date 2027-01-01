import { CHUNK_SIZE, MAX_TOTAL_BYTES } from "@whimsync/core";

// Plain text at or under one chunk skips the chunking engine.
export const FAST_PATH_CHAR_LIMIT = CHUNK_SIZE;

// How long a request waits for the queue's Redis connection before it fails.
export const QUEUE_READY_TIMEOUT_MS = 2000;

// Body of a text ingestion: 50,000 characters, JSON-escaped, plus metadata.
export const MAX_JSON_BODY_BYTES = 1024 * 1024;

// Texts of a batch are ingested one after the other while the request waits.
export const MAX_BATCH_ITEMS = 100;
export const MAX_BATCH_BODY_BYTES = 5 * 1024 * 1024;

// `MAX_TOTAL_BYTES` caps the files alone. The multipart body also carries
// boundaries, part headers and the other form fields.
export const MAX_UPLOAD_BODY_BYTES = MAX_TOTAL_BYTES + 1024 * 1024;

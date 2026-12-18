# Whimsync Background Worker (`@whimsync/worker`)

Asynchronous BullMQ worker engine running on Bun, orchestrating content chunking, LLM cognitive extraction, and atomic mutation evaluation.

---

## 1. Overview

`apps/worker` offloads heavy and non-deterministic workloads from the API:
1. **Chunking Pipeline:** Splits structured documents and raw text into granular chunks while computing exact character offsets.
2. **Cognitive Extraction & Mutation Engine:** Performs single-call Gemini extraction, buffers pending claims, and commits atomic status transitions against candidate prior claims.

---

## 2. Consumers & Queue Interfaces

### 1. Chunker Consumer (`chunkerConsumer.ts`)
- **Queue:** `chunking`
- **Payload:** `ChunkingJobData` (`orgId`, `workspaceId`, `sourceId`, `ingestionId`, `sourceType`, `storageKey`, `rawTextInline`, `fileExtension`)
- **Workflow:**
  1. Sets the ingestion to `chunking` and fetches source text (from MinIO or inline).
  2. Routes through `chunkerEngine`:
     - Markdown: Header-aware AST splitting preserving hierarchical `# Heading` paths.
     - Pure Code: AST-aware function/class boundary splitting across languages.
     - JSON: Object/array boundary-aware splitting.
     - Plain Text: Paragraph and sentence fallback splitting.
  3. Computes sequential monotonic character offsets (`chunkStartOffset`, `chunkEndOffset`). Chunks that cannot be located are placed directly after the previous chunk.
  4. Embeds every chunk (768-dim, batched) before writing anything, then in one transaction inserts the chunks with their embeddings and completes the ingestion (`status = completed`: chunks are searchable). `ingestion_chunks.dream_status` is `pending` for `memory` ingestions and `skipped` for `only_rag`. Failures record `error_message` and `completed_at`.
  5. `mode: "append"` ingestions skip content the source already holds (`sources.content_hash`; a `memory` repeat of `only_rag` content becomes `pending`). Otherwise plain, heading-less text first fills the source's last chunk up to `CHUNK_SIZE`, and only the changed and new chunks are embedded.
  6. For `memory` ingestions, schedules consolidation per source (`dream:{workspaceId}:{sourceId}`): `instant` (or buffers hitting `15` pending chunks / `3000` approx tokens) runs or promotes immediately; smaller `dynamic` buffers debounce for `3 min` inactivity, clamped by a `15 min` max-wait ceiling from the oldest pending chunk (`DreamingConfig.schedule`). Retries skip splitting/inserting if the ingestion is already `completed`.
- `preChunked` jobs (the API's inline fast path) skip steps 1-3 and only embed the existing chunk.

### 2. Consolidation Consumer (`consolidationConsumer.ts`)
- **Queue:** `consolidation` (serialized per source via a Redis lease + `DelayedError` backoff on contention)
- **Payload:** `ConsolidationJobData` (`orgId`, `workspaceId`, `sourceId`, `mode`, optional `ingestionId`)
- **Config:** `resolveDreamingConfig(process.env)` (`DREAM_*` env vars, see `.env.example`); whimsync-evals drives the same pipeline with per-run overrides.
- **Workflow** (`cognitive/dreamRun.ts` around the pure `runDreamPipeline`):
  1. Atomically claims every `pending` chunk of the source (`ingestion_chunks.dream_status = queued`); chunks arriving meanwhile wait for the next run.
  2. Step 4a (`noiseGate.ts`): scores batches of chunks (`chunks[]` + `rubrics`) with TypeSafe Jev; chunks below the threshold become `filtered` (score kept in `dream_score`). Fails open.
  3. Step 4b (`contextPrep.ts`): groups kept chunks up to `maxGroupChunks` (`25`, without splitting on filtered gaps) and attaches a filtered predecessor as read-only context when `attachPrevChunk` is enabled.
  4. Step 4c (`claimPersistence.fetchCandidateClaims`): reuses unit chunk embeddings (mean-pooled + L2-normalized across multi-chunk units) for `pgvector` HNSW (`hnsw.iterative_scan = 'relaxed_order'`) fused via RRF with ParadeDB BM25 (`|||`) and optional latest source claims (`hybrid` | `hybrid_recent`), excluding non-active and expired (`forget_after`) claims.
  5. Step 4d (`consolidator.ts`): one structured Gemini call per unit (`maxOutputTokens: 32768`; claims with `forgetAfter` and inline `chunkIndex` evidence, semantic edges, entities, and `update`/`delete` mutations via `replacementTempId`).
  6. Per unit (sequentially so unit N+1 retrieves unit N's fresh claims): writes `pending_review` claims, then `mutationEngine` commits in one transaction (supersede, flip to `active`, `UPDATES` edges, evidence offsets into the exact chunk, semantic edges, entities) and marks the unit's chunks `consolidated`.
  7. Settles each ingestion's `dreaming_status`. A failed unit's chunks return to `pending` for the retry, or become `failed` on the last attempt.

### 3. Storage Sweep (`storageSweepConsumer.ts`)
- **Queue:** `storage-sweep`, fed by a BullMQ job scheduler (one per cluster, every `STORAGE_SWEEP_INTERVAL_MS`).
- **Why:** `replace` releases a deleted ingestion's objects right after its request commits (`releaseIngestionArtifacts` in `apps/api`), but some objects are written or left behind afterwards: a parser still running for the deleted ingestion, a failed best-effort delete, or an upload whose request died before its row was inserted.
- **Workflow (`storage/storageSweep.ts`):** Streams every key under `uploads/`, groups keys by ingestion ID (`uploads/{orgId}/{workspaceId}/{ingestionId}/...`), and for ingestions whose row no longer exists deletes the objects that are older than `STORAGE_SWEEP_GRACE_MS` and not referenced by any remaining ingestion (the parse cache shares keys). Keys outside that layout are left alone.

---

## 3. Environment Variables

| Variable | Description | Example / Default |
|---|---|---|
| `DATABASE_URL` | PostgreSQL connection string | `postgres://whimsync:whimsync_dev_pass@localhost:5432/whimsync` |
| `REDIS_URL` | Redis connection string for BullMQ | `redis://localhost:6379` |
| `GEMINI_API_KEY` | Google Gemini API key | Required |
| `LLM_MODEL` | Gemini model for structured extraction | `gemini-2.5-flash` |
| `MINIO_ENDPOINT` | MinIO host | `localhost` |
| `MINIO_PORT` | MinIO port | `9000` |
| `MINIO_USE_SSL` | MinIO SSL flag | `false` |
| `MINIO_ACCESS_KEY` | MinIO access key | `whimsync` |
| `MINIO_SECRET_KEY` | MinIO secret key | `whimsync_dev_pass` |
| `MINIO_BUCKET` | S3 bucket name | `whimsync-cold` |
| `STORAGE_SWEEP_INTERVAL_MS` | How often the orphaned-artifact sweep runs (`0` disables it) | `21600000` (6 h) |
| `STORAGE_SWEEP_GRACE_MS` | Minimum age of an object before the sweep may delete it | `3600000` (1 h) |

---

## 4. Development & Testing

```bash
# Run worker process in development mode with hot reload
bun run dev

# Run worker unit tests (chunkers, detectors, extractors)
bun test
```

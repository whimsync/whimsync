# Whimsync Background Worker (`@whimsync/worker`)

Asynchronous BullMQ worker engine running on Bun, orchestrating content chunking, LLM cognitive extraction, and atomic mutation evaluation.

---

## 1. Overview

`apps/worker` offloads heavy and non-deterministic workloads from the API:
1. **Chunking Pipeline:** Splits structured documents and raw text into granular chunks while computing exact character offsets.
2. **Cognitive Extraction & Mutation Engine:** Performs single-call structured extraction, buffers pending claims, and commits atomic status transitions against candidate prior claims.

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
     For files and inline text alike, `prepareRun.ts` groups ordered memory spans by ingestion. One model request summarizes each uncached ingestion, preserving names, roles and relationships. The summary and optional content hint never select spans. `DREAM_SUMMARY_MODEL` defaults to `gemini-3.1-flash-lite`, `DREAM_SUMMARY_TIMEOUT_MS` to 90000. Disable with `DREAM_SUMMARY_ENABLED=false`.
     Migrations 0012 and 0013 store `ingestions.memory_summary` and `ingestions.memory_content_type` together. The same call classifies by primary purpose, so filings use `organizational` and resumes use `personal_professional`. Retries reuse both fields. Older summaries without a recognized type use the shared rubric. Successful summaries are cached before filtering and combined into the source overview. Replace clears them. Provider errors including oversized inputs leave the ingestion unsummarized and all entries still go to Jev. Usage appears in `outcome.analysis.usage`.
  2. Step 4a (`noiseGate.ts`) scores all entries with TypeSafe Jev and read-only context. Entries below the threshold become `filtered` (score kept in `dream_score`). Fails open.
  3. Step 4b (`contextPrep.ts`): groups kept chunks up to `maxGroupChunks` (default `4`, without splitting on filtered gaps) and attaches the preceding chunk as read-only context when `attachPrevChunk` is enabled. Set `DREAM_CONTEXT_MAX_GROUP_CHUNKS` to `1`–`64` or `all` for one extraction per file or contiguous inline group. Set `DREAM_CONTEXT_TARGET_TOKENS` to pack by qualified text volume instead. Unless an explicit numeric chunk limit is also provided, the target replaces the four-chunk default. The worker estimates one token per three UTF-8 bytes including chunk labels. It starts a new unit before exceeding the target and sends a single oversized chunk intact. Summaries, previous context, prior claims and instructions add tokens beyond this estimate. Without a target, `all` can exceed provider limits.
  4. Step 4c (`claimPersistence.fetchCandidateClaims`): reuses unit chunk embeddings (mean-pooled + L2-normalized across multi-chunk units) for `pgvector` HNSW (`hnsw.iterative_scan = 'relaxed_order'`) fused via RRF with ParadeDB BM25 (`|||`) and optional latest source claims (`hybrid` | `hybrid_recent`), excluding non-active and expired (`forget_after`) claims.
  5. Step 4d (`consolidator.ts`): read-only summaries and hints inform attribution without entering retrieval or evidence. One structured model call per unit (`maxOutputTokens: 32768`; claims with `forgetAfter` and inline `chunkIndex` evidence, semantic edges, entities, and `update` with `replacementTempId` or whole-claim `retract`).
  6. Per unit (sequentially so unit N+1 retrieves unit N's fresh claims): writes `pending_review` claims, then `mutationEngine` commits in one transaction (supersede, flip to `active`, `UPDATES` edges, evidence offsets into the exact chunk, semantic edges, entities) and marks the unit's chunks `consolidated`.
     Before persistence the worker removes claims without an exact nonblank excerpt in a selected raw span, exact duplicates within a unit and dependent edges or updates. Logs report preparation and total time plus dropped claims.
  7. Settles each ingestion's `dreaming_status`. A failed unit's chunks return to `pending` for the retry, or become `failed` on the last attempt.

### 3. Storage Sweep (`storageSweepConsumer.ts`)
- **Queue:** `storage-sweep`, fed by a BullMQ job scheduler (one per cluster, every `STORAGE_SWEEP_INTERVAL_MS`).
- **Why:** `replace` releases a deleted ingestion's objects right after its request commits (`releaseIngestionArtifacts` in `apps/api`), but some objects are written or left behind afterwards: a parser still running for the deleted ingestion, a failed best-effort delete, or an upload whose request died before its row was inserted.
- **Workflow (`storage/storageSweep.ts`):** Streams every key under `uploads/`, groups keys by ingestion ID (`uploads/{orgId}/{workspaceId}/{ingestionId}/...`), and for ingestions whose row no longer exists deletes the objects that are older than `STORAGE_SWEEP_GRACE_MS` and not referenced by any remaining ingestion (the parse cache shares keys). Keys outside that layout are left alone.

### 4. Webhooks (`webhookConsumer.ts`)
- **Queue:** `webhooks`, a scheduled job every 5 seconds. Its own queue, so slow receivers never delay ingestion.
- **Events:** Ingestion events become `webhook_deliveries` rows through the database trigger `ingestion_webhook_events`, in the transaction that changes the ingestion (API, worker or extractor). Memory events are read from `memory_changes` (`queueMemoryEvents`).
- **Delivery (`webhooks/webhookDelivery.ts`):** Claims due rows with `SKIP LOCKED`, at most 5 per webhook at once, and sends them. Failures are retried for about a day, and a webhook that keeps failing is disabled. Ended deliveries are kept for 30 days.
- **Safety (`webhooks/sendWebhook.ts`):** HTTPS only. The host is resolved once, every address must be public, and the connection is pinned to a checked address. Redirects are not followed.

### 5. Exports (`exportConsumer.ts`)
- **Queue:** `exports`, one job per `exports` row, and an hourly cleanup job.
- **Workflow (`exports/memoryExport.ts`):** Reads the memories page by page in one `REPEATABLE READ` transaction into a temporary file, then uploads it to `exports/{orgId}/{workspaceId}/{exportId}.jsonl`. The worker needs disk space for the largest export.
- **Cleanup:** Deletes files that expired or whose row is gone, such as those of a deleted workspace. Fails exports that are unfinished after 6 hours, and deletes rows after 30 days.

---

## 3. Environment Variables

| Variable | Description | Example / Default |
|---|---|---|
| `DATABASE_URL` | PostgreSQL connection string | `postgres://whimsync:whimsync_dev_pass@localhost:5432/whimsync` |
| `REDIS_URL` | Redis connection string for BullMQ | `redis://localhost:6379` |
| `GEMINI_API_KEY` | Google Gemini API key | Required |
| `LLM_MODEL` | Fallback extraction model | `gemini-3.5-flash-lite` |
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

### Claim lifecycle

Run `bun run db:migrate` before restarting workers. Migration 0015 removes obsolete relationship rows and enum values. The repository migration runner rebuilds the partial indexes in the same transaction. Running the generated SQL alone skips these steps.

New claims activate from pending review. The model returns the complete replacement for an update and selects still-valid verbatim spans from the targeted prior claim. Only unique matches within that predecessor's evidence can carry over. Stale targets or invalid selections roll back the unit. Retractions retain the reason and have no replacement.

New semantic edges are limited to `CONTRADICTS` and `DERIVES`. The worker writes `UPDATES` for version history. Retirement closes active semantic and entity edges. Retrieval excludes due claims immediately. A separate recurring BullMQ job on the storage sweep queue archives due claims as `expired` every 15 minutes. Set `DREAM_EXPIRY_INTERVAL_MS=0` to disable this job. Archiving preserves source text, evidence and version history. Another daily job on the same queue deletes change log entries older than 91 days.

### Choosing inference providers

Each stage accepts `gemini` (the default), `openai` or `anthropic`. Set the stage model and corresponding API key together. The following example uses OpenAI Responses for summaries and Anthropic Messages for extraction. Supply `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` separately. Embeddings still use `GEMINI_API_KEY`.

```dotenv
DREAM_SUMMARY_PROVIDER=openai
DREAM_SUMMARY_MODEL=gpt-6-luna
DREAM_SUMMARY_REASONING=low
DREAM_CONSOLIDATION_PROVIDER=anthropic
DREAM_CONSOLIDATION_MODEL=claude-haiku-5-5
DREAM_CONSOLIDATION_REASONING=medium
DREAM_CONTEXT_TARGET_TOKENS=20000
```

Reasoning accepts `default` (omit the setting), `low`, `medium`, or `high` where supported. Only Gemini receives the temperature setting. A positive `DREAM_CONSOLIDATION_MAX_OUTPUT_TOKENS` is mandatory for Anthropic. For Gemini and OpenAI, zero omits this parameter and leaves the provider limit in effect. The benchmark used `gemini-helium`, low reasoning, zero output limit, no previous chunk and a 20,000-token packing target.

### Consolidation candidate policy

Set `DREAM_CANDIDATE_POLICY` on the worker. Apply the generated memory relation migration before starting the updated worker. The prompt can propose an `EXTENDS` link from a new claim to a supplied prior when both remain true and the new one adds material progress. Version links remain automatic.

| Policy | Selection | Prompt metadata |
| --- | --- | --- |
| standard (default) | Existing fusion and recent pins | Existing fields |
| lexical | Bounded lexical promotion | Existing fields |
| history | Lexical promotion with past-due active versions eligible for vector and BM25 matching | Existing fields |
| history_metadata | Same as history | Also includes forgetAfter |

The lexical policies fetch up to twice the configured top K from ParadeDB. The normal fusion sees the original depth. Within the original result count, up to one fifth of top K (at most five positions) can promote matches using the strongest line overlap, weighted by term rarity within that shortlist. Recent source pins remain unexpired and protected. Only selected candidates receive evidence.

Past-due means an active claim whose usefulness date has passed. The history policies still exclude archived, retracted, superseded and pending versions. The atomic transaction rechecks workspace and active status. The policy does not change expiration processing or public search.

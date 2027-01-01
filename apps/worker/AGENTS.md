# Whimsync Worker — Agent Coding Rules (`apps/worker`)

Instructions for AI coding agents developing the BullMQ background worker, chunkers, cognitive extractors, and mutation engine in `apps/worker`.
For architectural rationale and setup instructions, see [README.md](./README.md).

---

## 1. Commands (Run from `apps/worker/` or Repository Root)

```bash
# Testing (run from apps/worker/)
bun test                                                  # Run all worker tests
bun test src/__tests__/chunkerService.test.ts             # Run a single test file
bun test src/__tests__/extractor.test.ts                  # Run extractor tests

# Type Checking & Linting (run from repo root)
bun run typecheck                                         # Verify TypeScript types
bun run lint                                              # Lint with Biome
```

---

## 2. Process Lifecycle & Graceful Shutdown
- **Runtime:** TypeScript running natively on Bun.
- **Graceful Shutdown:** All worker instances (`chunkerWorker`, `consolidationWorker`, `storageSweepWorker`, `webhookWorker`, `exportWorker`) and database connections must be cleanly closed inside `gracefulShutdown()` in `src/index.ts`. Never exit without closing BullMQ workers.

---

## 3. Chunker Pipeline Rules (`src/chunking/`)
- **Syntax Routing:** Use `chunkerEngine.ts` to inspect file extensions and content heuristics:
  - Markdown: Split by headers while preserving hierarchical `# Heading` paths.
  - Code: Split by language AST function and class boundaries.
  - JSON: Split along top-level object/array boundaries.
  - Plain Text: Split along paragraph and sentence boundaries.
- **Monotonic Offsets:** `calculateChunkOffsets()` must guarantee forward-only character progression (`chunkStartOffset`, `chunkEndOffset`). Chunk offsets must never leap backwards and stay within the source text.
- **Approximate Offsets:** Chunks not found verbatim (prefix-only match, or not found because a splitter rewrote the text) get an estimated span and `offsetsApproximate: true`, persisted as `chunks.offsets_approximate`. Never present such spans as exact citations.
- **Retries:** Mark an ingestion `failed` only on the job's final attempt (`isFinalAttempt` in `src/services/jobAttempts.ts`); `markStatusChunking` clears an earlier attempt's `error_message` and `completed_at`.
- **Atomic Batch Insert:** Chunks are embedded first, then batch-persisted to the `chunks` table with their embeddings, together with the ingestion's move to `completed` (searchable), its `total_chunks` and `dreaming_status`, inside a single database transaction (`chunkerRepository.persistIndexedChunks`). Chunk offsets are non-null.

---

## 3a. Storage Sweep (`src/storage/storageSweep.ts`)
- Only delete objects whose ingestion row is gone, that are older than the grace period (uploads happen before their row is committed), and that no remaining ingestion references (`raw_storage_key`, `converted_pdf_storage_key`, `markdown_storage_key`).
- Never load the whole bucket listing into memory: stream it and check ingestions in batches.

---

## 4. Cognitive Extraction Rules (`src/cognitive/`)
- **Configurable Stage 4:** Every strategy choice (filter, context, retrieval, consolidation, schedule) comes from `DreamingConfig` (`@whimsync/core`). Keep `noiseGate`, `contextPrep`, `retrieval` and `consolidator` free of database access: whimsync-evals calls them directly.
- **Candidate Prior Retrieval:** Retrieve active, unexpired (`forget_after`) candidate claims of the job's `workspace_id`. The vector signal orders by cosine distance (`<=>` on the inline `memory_claims.embedding`) with `hnsw.iterative_scan = 'relaxed_order'`, repeating the partial HNSW predicate (`status = 'active' AND embedding IS NOT NULL`) with the bare distance expression; the BM25 signal uses ParadeDB (`|||`, `pdb.score`) on the partial `status = 'active'` index; signals are fused by reciprocal rank (`hybrid` | `hybrid_recent`).
- **Single-Call Inference:** Prompts the configured consolidation model (`LLM_MODEL` by default) once per extraction unit with candidate claims and unit text using `responseJsonSchema: CognitiveExtractionResultJsonSchema` (from `@whimsync/core`). Never split claim generation and mutation proposals into separate LLM calls.
- **Pending Review Invariant:** Every extracted claim must be durably written to `memory_claims` with `status = 'pending_review'` along with its inline embedding and the source's `metadata` before mutation evaluation runs. If that unit's mutation commit then fails, discard exactly the rows it wrote that are still `pending_review` (`discardPendingClaims`) before the run releases the unit for retry; that cleanup takes the source's shared lock and prelocks its claim IDs in ascending order, as the mutation engine and an append's metadata sync do, so the two cannot deadlock; never purge a source's `pending_review` rows wholesale, since another run may own them. `pending_review` claims must never be retrievable in query endpoints.

---

## 5. Atomic Mutation Engine (`src/mutations/`)
All mutations and status transitions must resolve within a **single database transaction (`db.transaction`)**:
1. **Mutations:** Active claims of the workspace marked `delete` or `update` transition to `status = 'superseded'`.
2. **Status Transition:** Flip the unit's newly extracted claims from `pending_review` to `active`. Link each applied update's replacement claim (`replacementTempId`) to the superseded claim with an `UPDATES` edge.
3. **Evidence Citations:** Insert character offset ranges (`startOffset`, `endOffset`, `excerpt`) into the `evidence` table linking active claims to the chunk (`chunk_id`).
4. **Knowledge Graph:** Insert relationship edges into `memory_relationships` with `ON CONFLICT DO NOTHING` (duplicate active edges are rejected by a partial unique index), upsert entities by `(workspace_id, normalized_name)`, and insert quintuplets (`context`, `reason`) into `entity_relationships`.
5. **Progress:** Mark the unit's `ingestion_chunks` slices `consolidated` (`markSpansConsolidated`) in the same transaction, save what was proposed but not kept in `dropped_claims` (never searchable), then log the changes with `recordMemoryChanges`, always last. The run then settles each ingestion's `dreaming_status` (`settleDreaming`).

---

## Review guidelines

- **Pending Review & Single-Call Invariants:** Flag any query path that can return `status = 'pending_review'` claims, and flag splitting claim extraction and mutation proposals across multiple LLM calls.
- **Atomic Persistence & Retries:** Flag chunk indexing (`persistIndexedChunks`) or mutation, evidence, and chunk progress transitions that execute outside a single `db.transaction`, and flag marking an ingestion `failed` before `isFinalAttempt`.
- **Chunk Offsets & Pure Cognitive Modules:** Flag backwards chunk offset progression, presenting `offsetsApproximate` spans as exact citations, or importing DB clients into `src/cognitive/{noiseGate,contextPrep,retrieval,consolidator}`.
- **Storage Sweep Safety:** Flag loading full S3/MinIO bucket listings in memory or deleting keys without checking grace period and all ingestion key columns (`raw_storage_key`, `converted_pdf_storage_key`, `markdown_storage_key`).

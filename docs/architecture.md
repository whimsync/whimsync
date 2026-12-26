# Whimsync — Master Architecture & Data Contracts

> **Canonical System Specification**
> Documents the complete, active architecture implemented across `apps/api`, `apps/extractor`, `apps/worker`, and `packages/db`.

---

## 1. System Overview

Whimsync is a stateful, explainable AI memory and context engine designed for AI assistants, coding agents, and multi-tenant applications.

### Core Implemented Capabilities
- **Single-Call Cognitive Extraction:** Evaluates an incoming chunk against prior candidate claims in a single structured model call, proposing claims, semantic relationship edges, entity quintuplets, and mutations.
- **Explainable Evidence Citations:** Every extracted claim links directly to immutable character offset ranges in source chunks via authoritative `evidence` records.
- **Multi-Stage Document Ingestion:** Handles plain text (fast-path <= `FAST_PATH_CHAR_LIMIT` = `CHUNK_SIZE` / 1200 chars), code/text files, and complex binary documents (PDF, DOCX, PPTX) via a Python layout parser and AST-aware chunking pipeline.
- **Unified Multi-Tenant Scoping:** Every account is an org; organizations and their workspaces form strict isolation boundaries enforced by composite foreign keys in PostgreSQL.
- **Postgres + pgvector Knowledge Store:** Leverages PostgreSQL with `pgvector` HNSW cosine similarity indexing (`vector_cosine_ops`) for low-latency claim retrieval.

---

## 2. Global Topology & Ingestion Pipeline

```mermaid
flowchart TD
    Client["Client / SDK / Dashboard"] -->|HTTP Request| API["apps/api (Hono on Bun)"]

    subgraph APILayer ["apps/api Entry & Auth"]
        API --> Auth["clerkAuth & authGuard()<br/>(Auto-provisions user, personal org, default workspace)"]
        Auth --> OrgGuard["orgGuard() & workspaceAuthGuard()"]
        OrgGuard --> ResolveSource["Resolve source<br/>(sourceId / customId / new) + insert ingestion"]
        ResolveSource --> IngestRouter{"Payload Type"}
    end

    IngestRouter -->|Plain Text <= 1200 chars| FastPath["Fast Path:<br/>Single chunk insert in DB"]
    FastPath -->|CHUNK_EXTRACTION_QUEUE| ExtractorWorker["apps/worker: extractionConsumer"]

    IngestRouter -->|Plain Text > 1200 chars| LongText["Long Text:<br/>raw text on the ingestion row"]
    LongText -->|CHUNKING_QUEUE| ChunkerWorker["apps/worker: chunkerConsumer"]

    IngestRouter -->|Binary Files: PDF, DOCX, PPTX| BinaryUpload["Store in S3/MinIO (raw)<br/>or reuse workspace parse cache"]
    BinaryUpload -->|DOCUMENT_PARSING_QUEUE| PyExtractor["apps/extractor (Python Worker)"]

    IngestRouter -->|Code / MD / TXT Files| TextUpload["Store in S3/MinIO (raw)"]
    TextUpload -->|CHUNKING_QUEUE| ChunkerWorker

    subgraph PythonExtractor ["apps/extractor (Document Parser)"]
        PyExtractor --> OfficeCheck{"Office File?"}
        OfficeCheck -->|Yes| LibreOffice["LibreOffice: Convert to PDF"]
        OfficeCheck -->|No / Converted| StrategyTier{"Parsing Tier"}
        StrategyTier -->|Balanced| ComplexityAnalysis["Complexity Analyzer<br/>(Scans / Dense Tables / Vector Graphics / Embedded Images)"]
        ComplexityAnalysis -->|Scanned / Vector Graphics / Dense Tables| LlamaParse["LlamaParse (external, opt-out per org/workspace)"]
        ComplexityAnalysis -->|Clean / Simple Tables / Embedded Images| PyMuPDF4LLM["PyMuPDF4LLM (Digital Text + write_images)"]
        PyMuPDF4LLM -->|Filtered / Deduped Images| VLMFigures["Gemini VLM (batched inline image descriptions)"]
        LlamaParse --> LinkInjector
        VLMFigures --> LinkInjector
        StrategyTier -->|Max| VLMFirst["Vision-First Gemini VLM"]
        VLMFirst --> VLM["Gemini VLM (Image-to-Markdown)"]
        PyMuPDF4LLM --> LinkInjector["Link Injector (PDF Annotations -> MD links)"]
        VLM --> LinkInjector
        LinkInjector --> StoreMD["Store document.md in MinIO"]
        StoreMD -->|CHUNKING_QUEUE| ChunkerWorker
    end

    subgraph TSWorker ["apps/worker (Bun)"]
        ChunkerWorker --> RouteSplit["ChunkerEngine<br/>(Markdown / Code AST / JSON / PlainText)"]
        RouteSplit --> CalcOffsets["calculateChunkOffsets()<br/>(Monotonic start/end char bounds)"]
        CalcOffsets --> PersistChunks["Persist chunks in DB<br/>(ingestion -> indexing)"]

        ExtractorWorker --> Summary["Cache a read-only summary per ingestion"]
        Summary --> NoiseGate["Score chunks with Jev and group qualifying chunks"]
        NoiseGate --> QueryEmb["Pool unit chunk embeddings"]
        QueryEmb --> CandidateRetrieval["Retrieve Active Candidate Claims in the workspace<br/>(partial HNSW, cosine distance <=>)"]
        CandidateRetrieval --> ConsolidationCall["One structured consolidation call per unit"]
        ConsolidationCall --> PendingBuffer["Durable Write: status = 'pending_review'<br/>+ inline embedding & source metadata"]
        PendingBuffer --> MutationEngine["mutationEngine.ts (Atomic DB Transaction)"]
    end

    subgraph DBCommit ["Atomic Transaction Finalization"]
        MutationEngine --> ApplyMutations["Evaluate mutations:<br/>update -> superseded, retract -> retracted"]
        MutationEngine --> FlipActive["Flip pending_review -> active"]
        MutationEngine --> InsertEvidence["Insert evidence character offset ranges"]
        MutationEngine --> InsertGraph["Insert memory_relationships & entity_relationships"]
        MutationEngine --> SettleChunk["Settle chunk & advance ingestion progress"]
    end
```

---

## 3. Scoping & Access Control Contract

Whimsync enforces a strict, unified organization model: **Every account is an org.**

### Scope Columns
Every domain row (`sources`, `ingestions`, `chunks`, `memory_claims`, `memory_relationships`, `entities`, `entity_relationships`) carries:

| Column | Nullable | Role |
|---|---|---|
| `org_id` | No | **Security Boundary:** The owning organization. |
| `workspace_id` | No | **Access Control Boundary:** Isolation unit inside the org. References `workspaces (id, org_id)` with a composite foreign key, so a row can never point at another org's workspace. |
| `source_id` | No (claims, ingestions, chunks) | **Ownership:** The persistent container (file, note or chat session) the data came from. Deleting a source cascades to its ingestions, chunks, claims and evidence. |

Edges (`memory_relationships`, `entity_relationships`) and chunk/claim references use composite foreign keys that include `workspace_id`, so cross-workspace links are rejected by PostgreSQL. Authorship (`sources.created_by_user_id`, `ingestions.created_by_user_id`) is nullable with `ON DELETE SET NULL`, so deleting a user never deletes shared knowledge.

### Sources & Ingestions
- A **source** has an immutable `id` and an optional per-workspace `custom_id` (e.g. `chat_session_1`, `customer:123`), a `title` (the opening words of its first chunk unless the caller gives one), a `summary` and source-level `metadata` that is copied onto every claim extracted from it. An `append` with `metadata` merges it into the source's and updates the source's existing claims to match.
- Every API call creates one **ingestion** row: a `create`, `append` or `replace` run against a source. `replace` deletes the source's earlier ingestions and claims, resets its `metadata` and `summary`, and after commit deletes the old ingestions' storage objects that no remaining ingestion still references (the parse cache shares objects).

### Roles & Workspace Permissions
- **Org roles (`org_role`):** `owner` (exactly one per org), `admin`, `member`. Owners and admins bypass workspace permission checks.
- **Workspace roles (`workspace_role`):** members are default-deny and need a `workspace_permissions` row: `viewer` reads; `editor` and `admin` read and write. Grants reference `org_memberships (org_id, user_id)`, so they can only be given to members of the same org and disappear when the membership is removed.
- **Workspace addressing:** API requests name a workspace by `slug` (unique per org); omitted means the org's `is_default` workspace.

### Automatic Provisioning Flow (`findOrProvisionUser`)
When an authenticated Clerk user makes their first API request:
1. `authGuard` intercepts the request and verifies the session token.
2. If the user does not exist in PostgreSQL, an atomic transaction:
   - Inserts the `users` row (email stored lowercase, unique case-insensitively).
   - Creates a personal organization in `orgs` (e.g., `"<Name>'s Org"`).
   - Assigns the user as `role: "owner"` in `org_memberships`.
   - Provisions the default workspace (`slug: "default"`, `is_default: true`).
   - Grants the owner `role: "admin"` in `workspace_permissions`.

### Timestamp Semantics
- `occurred_at`: Real-world event time, set only when the source text states it (null otherwise).
- `recorded_at`: System write time (when the row was first written; immutable).
- `updated_at`: System update time (bumped whenever the row is modified).
- `ingestions.completed_at`: When the ingestion reached `completed` or `failed`.
- **Bitemporal Tracking (`memory_relationships` & `entity_relationships`):**
  - Event time (`valid_at`, `invalid_at`): Was this relationship statement true in reality during this interval?
  - Transaction time (`tx_created_at`, `tx_expired_at`): When did the system believe this relationship was true?

---

## 4. Pipeline Stages & Queue Topology

Redis serves purely as **transient queue plumbing** via BullMQ. All large files and intermediate artifacts use the **Claim Check Pattern** via S3/MinIO.

### S3 / MinIO Key Structure
```
uploads/{orgId}/{workspaceId}/{ingestionId}/
├── raw.{ext}          # Original uploaded file
├── converted.pdf      # Normalized PDF (if converted from DOCX/PPTX)
├── document.md        # Parsed Markdown from layout extraction
└── llamaparse/{tier}-{version}/page_{n}.md   # Balanced tier: cached LlamaParse page results (BullMQ retries reuse them)
```

### Stage 1: API Gateway (`apps/api`)
- `POST /v1/memories`: Accepts plain text for a target source (`sourceId`, `customId`, or a new source) in a workspace. If <= `FAST_PATH_CHAR_LIMIT` (1200 chars), stores one row in `chunks` and enqueues to `chunk-extraction`. If > 1200 chars, stores the text on the ingestion and enqueues to `chunking`.
- `POST /v1/memories/upload`: Accepts multipart file uploads. Calculates SHA-256: bytes already in the target source are reported as `existing`; identical bytes elsewhere in the workspace reuse the stored raw file and parsed Markdown (Stage 2 parse cache, `ingestions (workspace_id, file_hash)`). Novel files are stored in MinIO. Binary documents (`.pdf`, `.docx`, `.pptx`) are dispatched to `document-parsing` (or straight to `chunking` on a parse-cache hit). Text and code files are dispatched directly to `chunking`.

### Stage 2: Binary Document Parser (`apps/extractor`)
- **Office Conversion:** Headless LibreOffice converts `.docx`, `.pptx`, `.xlsx` to standardized PDF.
- **Tier-Based Layout Parsing:**
  - `Balanced` *(Default)*: Per-page routing (`complexity.py`, `router.py`).
    - Text: `clean`, `vector-table`, `embedded-images`, and `sparse-raster` pages run **PyMuPDF4LLM** (`write_images=True`); `scanned`, `no-text`, `garbled`, `vector-graphic`, `sparse-vector`, and `dense-vector-table` pages use **LlamaParse** (`cost_effective` tier, only routed pages billed via `target_pages`).
    - Images: `pymupdf4llm` writes embedded/rasterized figures on `PyMuPDF` pages; `image_enricher.py` filters tiny icons/dividers/repeating furniture, deduplicates by pixel hash, compresses to JPEG, and describes unique images in batches via Gemini (`VLM_BALANCED_MODEL`) to replace each image and its picture text inline. Images without a description keep their picture text as plain text.
    - Fallbacks: LlamaParse unavailable, opted out, or failing for a page -> full-page Gemini VLM (`VLM_BALANCED_MODEL`) -> PyMuPDF4LLM.
    - Cost guards: `PARSE_MAX_PAID_PAGES`, `PARSE_MAX_IMAGES`.
  - `Max`: Vision-dominant layout parsing routing non-trivial pages to Gemini VLM.
- **External processing:** Balanced sends routed pages of tenant documents to **LlamaParse** (LlamaIndex cloud) when `LLAMA_CLOUD_API_KEY` is set; orgs or workspaces listed in `LLAMAPARSE_DISABLED_SCOPES` (`<org_id>` or `<org_id>/<workspace_id>`) are never sent.
- **Link Injection:** Extracts PDF annotation URIs and injects them as Markdown links.
- **Handoff:** Saves `document.md` to MinIO, updates the `ingestions` row (including `parse_metadata`: pages per engine, figures described, estimated cost, cost-guard flags), and enqueues to `chunking`. Failures set `status = 'failed'`, `error_message` and `completed_at`.

### Stage 3: Chunker Pipeline (`apps/worker`)
- **Syntax Routing:** Dispatches content dynamically based on extension and syntax detection:
  - Markdown: Header-aware AST splitting preserving hierarchical `# Heading` paths.
  - Pure Code: AST-aware function/class boundary splitting.
  - JSON: Object/array boundary-aware splitting.
  - Plain Text: Paragraph and sentence fallback splitting.
- **Monotonic Offsets:** `offsetCalculator.ts` computes sequential character offsets (`chunkStartOffset`, `chunkEndOffset`) across the original text.
- **Persistence:** Batch inserts rows into `chunks` and moves the ingestion to `indexing` with `total_chunks` in one transaction.

### Stage 4: Cognitive Extraction & Mutation Engine (`apps/worker`)
- **Ingestion context.** One summary call per uncached ingestion supplies read-only context for attribution. Jev scores individual chunks. The worker groups qualified chunks in units of up to four by default. Setting `DREAM_CONTEXT_TARGET_TOKENS` enables packing by estimated token volume, with an optional explicit chunk limit.
- **Expiry.** Retrieval excludes claims as soon as they are due. A recurring BullMQ job marks them `expired` and closes active semantic and entity relationships every 15 minutes by default.
- **Candidate Prior Retrieval:** Reuses each unit's pre-computed chunk embeddings (mean-pooled and L2-normalized across multi-chunk units) for `pgvector` HNSW cosine search (`<=>`, `hnsw.iterative_scan = 'relaxed_order'`) fused via RRF with ParadeDB BM25 (`|||`) and optional recent same-source claims (`hybrid` | `hybrid_recent`), excluding non-active and expired (`forget_after`) claims.
- **Single structured call.** Each unit sends candidate claims and tagged chunks to the consolidation model (`gemini-3.5-flash-lite` by default). Summarisation and consolidation independently support Gemini, OpenAI and Anthropic. The structured response contains the following fields.
  - `claims`: Proposed memory claims with temporary IDs, a `claim_kind`, optional `occurredAt`/`forgetAfter`, and inline `evidence: [{ chunkIndex, excerpt }]`.
  - `memoryRelationships`: Semantic edges (`CONTRADICTS`, `DERIVES`).
  - `entityRelationships`: Subject-predicate-object-context quintuplets with a `reason`.
  - `mutations`: Proposed `update` (`replacementTempId`) or `retract` actions on active candidate claims (unchanged candidates omitted).
- **Pending Review Buffer:** Inserts new claims into `memory_claims` with `status = 'pending_review'`, their batched embeddings and the source's `metadata`.
- **Sequential Per-Unit Commit (`db.transaction`):** Units commit sequentially so unit N+1 retrieves unit N's fresh claims. Inside each transaction:
  1. Applies mutations: marks replaced claims `superseded` and withdrawn claims `retracted`. The model writes the complete replacement. The transaction validates selected `retainedEvidence` against the old version’s source spans before linking them to the replacement.
  2. Activates the unit's newly extracted claims by flipping `pending_review` to `active`.
  3. Links `UPDATES` edges for applied `update` mutations (`replacementTempId` -> `targetClaimId`).
  4. Inserts evidence citations linking active claims to the targeted chunk and character offsets.
  5. Inserts semantic edges into `memory_relationships` (duplicate active edges are skipped).
  6. Upserts entities by `(workspace_id, normalized_name)` and inserts quintuplets into `entity_relationships`.
  7. Marks the unit's chunks `consolidated`, then settles the ingestion's `dreaming_status`.

---

## 5. Database Schema (PostgreSQL + pgvector)

The authoritative design is [`packages/db/docs/schema.dbml`](../packages/db/docs/schema.dbml), with rationale in [`SCHEMA_REDESIGN.md`](../packages/db/docs/SCHEMA_REDESIGN.md).

```mermaid
erDiagram
    USERS ||--o{ ORG_MEMBERSHIPS : "has"
    ORGS ||--o{ ORG_MEMBERSHIPS : "contains"
    ORGS ||--o{ WORKSPACES : "owns"
    WORKSPACES ||--o{ WORKSPACE_PERMISSIONS : "scopes"
    ORG_MEMBERSHIPS ||--o{ WORKSPACE_PERMISSIONS : "grants"
    WORKSPACES ||--o{ SOURCES : "contains"
    SOURCES ||--o{ INGESTIONS : "receives"
    INGESTIONS ||--o{ CHUNKS : "splits into"
    SOURCES ||--o{ MEMORY_CLAIMS : "owns"
    MEMORY_CLAIMS ||--o{ MEMORY_RELATIONSHIPS : "source/target"
    MEMORY_CLAIMS ||--o{ EVIDENCE : "cited by"
    CHUNKS ||--o{ EVIDENCE : "supports"
    WORKSPACES ||--o{ ENTITIES : "contains"
    ENTITIES ||--o{ ENTITY_RELATIONSHIPS : "subject/object"
    MEMORY_CLAIMS ||--o{ ENTITY_RELATIONSHIPS : "grounds"
```

### Table Definitions

1. **`users`:** Provider-agnostic identity (`id` = Clerk ID in hosted mode, `email` unique on `lower(email)`, `name`, `avatar_url`).
2. **`orgs`:** Tenant organization boundaries (`id`, `name`, timestamps).
3. **`org_memberships`:** User memberships (`org_id`, `user_id` -> `users`, `role: org_role`), at most one `owner` per org.
4. **`workspaces`:** Isolation units within an org (`id`, `org_id`, `slug` unique per org, `name`, `description`, `is_default`).
5. **`workspace_permissions`:** Member grants (`workspace_id`, `org_id`, `user_id`, `role: workspace_role`, `granted_by`).
6. **`sources`:** Persistent containers (`custom_id`, `created_by_user_id`, `title`, `summary`, `metadata`).
7. **`ingestions`:** One `create` / `append` / `replace` run of a source (`operation`, `source_type`, `raw_text`, file metadata and `file_hash`, storage keys, `status: ingestion_status`, `dreaming`, `parsing_tier`, `parse_metadata`, `error_message`, chunk counters, `completed_at`).
8. **`chunks`:** Raw, immutable input text chunks (`ingestion_id`, `source_id`, `chunk_index`, non-null monotonic offsets, `offsets_approximate` when the span was estimated, `heading_path`, `status: chunk_status`).
9. **`memory_claims`:** Atomic statements owned by a source (`content`, `kind: claim_kind`, `status: claim_status`, `confidence`, `categories`, `metadata`, inline `embedding vector(768)`, `occurred_at`, `recorded_at`). Indexed for scoped and per-source listing, metadata (`GIN jsonb_path_ops`), full-text (`GIN to_tsvector`) and vector search (partial HNSW).
10. **`memory_relationships`:** Bitemporal edges between claims of one workspace (`relation: memory_relation`, `confidence`, `reason`); duplicate active edges are rejected by a partial unique index.
11. **`evidence`:** Character offset and bounding-box citations into chunks (`claim_id`, `chunk_id`, `start_offset`, `end_offset`, `excerpt`, `bboxes`, `confidence`).
12. **`entities`:** Canonical entities per workspace (`canonical_name`, `normalized_name` unique per workspace, `type`, `aliases` with a GIN index, optional `embedding`).
13. **`entity_relationships`:** Bitemporal subject-predicate-object-context quintuplets grounded in a claim; exactly one of `object_entity_id` / `object_literal` is set.

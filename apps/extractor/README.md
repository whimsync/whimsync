# Whimsync — Binary Parser Worker (`apps/extractor`)

Stage 2 of the Whimsync Multi-Stage Document Ingestion Pipeline.

---

## 1. Overview

The `apps/extractor` service is an asynchronous Python worker responsible for converting binary documents (PDF, DOCX, PPTX) into clean, high-fidelity Markdown, normalizing layout, extracting links, and enqueuing the result to the TypeScript Chunker Worker (`CHUNKING_QUEUE`).

### Core Features
1. **Office to PDF Conversion:**
   - Converts `.docx`, `.pptx`, `.xlsx` to normalized PDF via headless LibreOffice (`soffice --headless --convert-to pdf`).
   - Persists normalized PDF as `converted.pdf` in S3 / MinIO for downstream citation alignment.
2. **Tier-Based Parsing Strategy:**
   - **`Balanced`** *(Default)*: Per-page routing (`src/parsing/complexity.py`, `router.py`, `strategies/balanced.py`). `clean`, `vector-table`, `embedded-images`, and `sparse-raster` pages run PyMuPDF4LLM (`write_images=True`); `image_enricher.py` filters tiny/furniture images, hashes/dedupes, JPEG-compresses, and sends unique images in batches to Gemini VLM (`VLM_BALANCED_MODEL`) to replace placeholders inline. `scanned`, `no-text`, `garbled`, `vector-graphic`, `sparse-vector`, and `dense-vector-table` pages route to LlamaParse (falling back to full-page VLM, then PyMuPDF4LLM).
   - **`Max`**: Vision-dominant layout parsing. Dispatches all non-trivial pages to Gemini VLM.
3. **Queue Plumbing:**
   - Consumes `document-parsing` from BullMQ (Redis) using the native Python `bullmq` package.
   - Updates the `ingestions` row in PostgreSQL (`parsing`, then Markdown keys and `parse_metadata`; on failure `failed` with `error_message` and `completed_at`).
   - Produces job to `chunking` queue for Stage 3 (`apps/worker`).

---

## 2. Configuration & Environment Variables

Create `.env` in `apps/extractor` (or rely on the root `.env`):

| Variable | Description | Default |
|---|---|---|
| `REDIS_URL` | Redis URL for BullMQ | `redis://localhost:6379` |
| `DATABASE_URL` | PostgreSQL connection string | `postgres://whimsync:whimsync_dev_pass@localhost:5432/whimsync` |
| `MINIO_HOST` | MinIO host | `localhost` |
| `MINIO_PORT` | MinIO port | `9000` |
| `MINIO_ACCESS_KEY` | MinIO access key | `whimsync` |
| `MINIO_SECRET_KEY` | MinIO secret key | `whimsync_dev_pass` |
| `MINIO_BUCKET` | S3 bucket name | `whimsync-cold` |
| `GEMINI_API_KEY` | Gemini API key (for VLM extraction) | Required for VLM |
| `VLM_MAX_MODEL` | Gemini vision model (Max tier) | `gemini-3.5-flash` |
| `VLM_BALANCED_MODEL` | Cheaper Gemini vision model for Balanced tier images & fallback | `gemini-3.1-flash-lite` |
| `VLM_CONCURRENCY` | Max concurrent VLM image requests | `3` |
| `VLM_MAX_RETRIES` | Max retries on rate limits (429) | `3` |
| `PARSE_ROUTE_POLICY` | JSON overrides of the per-reason routing policy | unset |
| `PARSE_MAX_PAID_PAGES` / `PARSE_MAX_IMAGES` | Per-document cost guards (0 = off) | `0` |
| `LLAMA_CLOUD_API_KEY` | LlamaParse key; unset disables the LlamaParse lane | unset |
| `LLAMAPARSE_TIER` | LlamaParse tier | `cost_effective` |
| `LLAMAPARSE_DISABLED_SCOPES` | `<org_id>` or `<org_id>/<workspace_id>` entries never sent to LlamaParse | empty |
| `VLM_BATCH_MAX_IMAGES` / `VLM_BATCH_TOKEN_BUDGET` | Images per Gemini request / image-token budget | `8` / `9000` |
| `VLM_MEDIA_RESOLUTION_STANDARD` / `_HIGH` | Media resolution for ordinary images / images from vector-only pages (diagrams, charts) | `medium` / `high` |
| `IMAGE_*` | Written image filters, dedupe, and JPEG compression (see `src/config.py`) | — |

Renamed variables are still read under their old names (the new name wins if both are set): `GEMINI_MODEL` → `VLM_MAX_MODEL`, `PARSE_MAX_CROPS` → `PARSE_MAX_IMAGES`, `VLM_BATCH_MAX_CROPS` → `VLM_BATCH_MAX_IMAGES`, `VLM_MEDIA_RESOLUTION_RASTER` / `_VECTOR` → `VLM_MEDIA_RESOLUTION_STANDARD` / `_HIGH`.

---

## 3. Setup & Running

### Requirements
- Python `>= 3.11`
- `uv` (recommended)
- LibreOffice (for Office document conversions)

### Install Dependencies
```bash
uv sync --extra dev
```

### Run Tests
```bash
uv run pytest
```

### Run Worker
```bash
uv run python -m src.main
```

# Whimsync API — Agent Coding Rules & Conventions (`apps/api`)

Instructions for AI coding agents developing routes, middleware, controllers, and services in `apps/api`.
For architectural rationale, design explanations, and curl examples, see [README.md](./README.md).

---

## 1. Commands (Run from `apps/api/` or Repository Root)

```bash
# Testing (run from apps/api/)
bun test                                              # Run all API tests
bun test src/__tests__/memoryRoutes.test.ts          # Run a single test file
bun test -t "ingestText"                             # Run a specific test by name

# Type Checking & Linting (run from repo root)
bun run typecheck                                     # Verify TypeScript types across workspaces
bun run lint                                          # Lint with Biome
```

---

## 2. File Placement Rules (`src/`)

Place code strictly in its designated directory to maintain clean separation of concerns:

| Directory | Responsibility | What Belongs Here |
|---|---|---|
| `src/routes/` | HTTP Route Definitions | URL routing, middleware mounting, and `validate()` bindings. |
| `src/controllers/` | Request/Response Adapters | Reads `c.req.valid()` via `ValidatedContext`, invokes services, formats responses. |
| `src/services/` | Business & Domain Logic | Pure TypeScript services, DB queries (`db.select/insert`), and MinIO calls. |
| `src/schemas/` | Input Validation | Zod schemas for request payloads, query params, and form uploads. |
| `src/middleware/` | Cross-Cutting Middleware | `clerkAuth`, `authGuard`, `orgGuard`, `workspaceAuthGuard`, `errorHandler`. |
| `src/types/` | Centralized Type System | `AppVariables`, `ValidatedContext`, session claims, and shared domain DTOs. |
| `src/lib/` | Reusable Utilities | Operational error classes (`errors.ts`), `pgErrorMap.ts`, `validate.ts`. |
| `src/config/` | Configuration & Constants | `constants.ts` (e.g. `FAST_PATH_CHAR_LIMIT`), CORS settings, Clerk config. |

---

## 3. Centralized Type System (`src/types/`)
- **Single Source of Truth:** All Hono context variables (`AppVariables`), session claims, and domain DTOs must live in `apps/api/src/types/`.
- **No Scattered Re-exports:** Never re-export or redefine `AppVariables`, `ValidatedContext`, or domain types inside controllers, services, or middleware. Always import directly (`import type { AppVariables, ValidatedContext } from "../types"`).

---

## 4. Validation & Error Handling Architecture
- **Standardized Route Validation (`lib/validate.ts`):** Never use raw `@hono/zod-validator`. Always use `validate("json" | "param" | "query" | "form", Schema)` from `../lib/validate`.
- **Controller Type Binding:** Controllers consuming validated input must type the context with `ValidatedContext<Target, typeof Schema>` and access cleaned data via `c.req.valid(target)`.
- **No Manual Error JSON:** Never return manual `c.json({ error: ... }, status)` for operational failures. Throw typed operational subclasses from `../lib/errors`:
  - `throw new UnauthorizedError(message)` -> `401 UNAUTHORIZED`
  - `throw new ForbiddenError(message)` -> `403 FORBIDDEN`
  - `throw new NotFoundError(resource)` -> `404 NOT_FOUND`
  - `throw new ValidationError(message, details)` -> `400 VALIDATION_ERROR`
  - `throw new ConflictError(message)` -> `409 CONFLICT`
  - `throw new ServiceUnavailableError(message)` -> `503 SERVICE_UNAVAILABLE`
- Strings stored in Postgres must not contain NUL: build their schemas from `schemas/text.ts`.
- Postgres errors are mapped by SQLSTATE in `lib/pgErrorMap.ts`; read the code with `getPgErrorCode(err)`, because Drizzle wraps driver errors and puts the code on `err.cause`.
- The global error handler (`middleware/errorHandler.ts`) intercepts exceptions and wraps them in `{ success: false, error: { code, message, details? } }`.

---

## 5. Middleware & Security Guards
Every authenticated route must apply the proper guard chain:
1. `clerkAuth`: Verifies Clerk identity or parses mock test headers (`x-test-clerk-user-id`), which are accepted only when `NODE_ENV` is `test` or `development`.
2. `authGuard()`: Verifies user exists in PostgreSQL or atomically provisions the user, personal organization, and its default workspace (`findOrProvisionUser`).
3. `orgGuard()`: Strictly validates the `x-org-id` header (must be a UUID, else 400) against user memberships. Sets `orgId` and `orgRole` in context.
4. `workspaceAuthGuard("read" | "write" | "admin")`: Resolves the workspace slug from the query, path or body (`workspace`, default: the org's default workspace; a present but malformed or empty slug is a 400, validated with `WorkspaceSelectorSchema` from `schemas/workspace.ts`), 404s if missing, and checks the member's workspace role (bypassed for `owner` and `admin`). Sets `workspace` in context. Place `bodyLimit` before it on upload routes. If the schema requires `workspace` in the body (search, forget, `PATCH`), run `validate` first and pass `{ bodyOnly: true }`, so the URL cannot select another workspace. Read routes require `?workspace=`: run `validate("query", ...)` first (`schemas/read.ts`), so a missing value is a 400 and not the default workspace.

---

## 5a. Verify (`verify/judge.ts`)
- No database access: `whimsync-evals` calls `judgeStatement` directly. After changing the prompt or reply format, run `bun run verify -- --runs 3` there. Wrong `supported` verdicts must stay at 0.
- A failure is a `503`, never an `unknown` verdict. Quotes are only returned if they are word for word in the stored text.

---

## 6. Ingestion Routing Rules (`services/memoryIngestService.ts`)
- **Sources First:** Every request resolves its target `source` (`sourceId`, `customId`, or a new source) and inserts an `ingestions` row in one transaction. Enqueue jobs only after that transaction commits.
- **Plain Text <= `FAST_PATH_CHAR_LIMIT`** (defined in `apps/api/src/config/constants.ts` as `CHUNK_SIZE` from `@whimsync/core`, currently 1200 chars): Insert one `chunks` row (`chunkIndex = 0`, `dream_status = skipped` until indexed, ingestion status `indexing`) and enqueue a `preChunked` job to `CHUNKING_QUEUE`, which embeds it and schedules dreaming. `taskType` (`memory` | `only_rag`) and `dreaming` (`dynamic` | `instant`) are persisted on every ingestion.
- **Plain Text > `FAST_PATH_CHAR_LIMIT`**: Insert the ingestion (`queued`) and enqueue to `CHUNKING_QUEUE`.
- **Uploaded Files:** Compute SHA-256. Bytes already in the target source return `existing`. Bytes elsewhere in the workspace reuse the stored raw file and, for binary documents, the parsed Markdown (Stage 2 parse cache via `ingestions_ws_file_hash_cache_idx`). Otherwise upload to MinIO (`uploads/{orgId}/{workspaceId}/{ingestionId}/raw.{ext}`).
  - Never await object storage inside `db.transaction`: upload first, and discard the object (`discardUploads`) if the transaction does not commit. Reused cache rows are read `FOR KEY SHARE` inside the transaction.
  - Parsed Markdown is reused only when it was produced at the requested `parsingTier` and its `parse_metadata.failed_pages` is empty.
  - Binary documents (`.pdf`, `.docx`, `.pptx`) -> enqueue to `DOCUMENT_PARSING_QUEUE`.
  - Code & text files -> enqueue directly to `CHUNKING_QUEUE`.
- **Replace:** `mode: "replace"` deletes the source's ingestions and claims, resets `metadata` (to the request's) and `summary`, and after commit releases the deleted ingestions' storage artifacts that no remaining ingestion references (`releaseIngestionArtifacts`). New and replaced sources without a `title` are left untitled for the chunker, which titles them from their first chunk (`persistIndexedChunks`); appends change the title only when `title` is given.
- Return `202 Accepted` immediately with the `ingestionId`. Enqueue through `enqueueOrFail`: if the queue is unreachable it marks the ingestion `failed`, so the row is never stuck in flight and a retried upload is not reported as `existing`. The request is a `503` only when nothing was accepted.

---

## 7. Testing Conventions (`__tests__/`)
- Unit and integration tests run with `bun test`.
- Use test headers for authenticated requests:
  - `x-test-clerk-user-id: "test_user_id"`
  - `x-test-clerk-email: "test@whimsync.test"`
  - `x-org-id: "<org-uuid>"`

---

## Review guidelines

- **Auth & Org Guard Chain:** Flag authenticated routes missing `clerkAuth` -> `authGuard()` -> `orgGuard()` -> `workspaceAuthGuard("read" | "write")` (with `bodyLimit` placed before `workspaceAuthGuard` on upload routes).
- **Transaction & Storage Ordering:** Flag MinIO/object-storage calls awaited inside `db.transaction`, reused cache lookups missing `FOR KEY SHARE`, or missing `discardUploads`/`releaseIngestionArtifacts` cleanup paths; verify changes to ingestion keys or cleanup match `apps/worker/src/storage/storageSweep.ts`.
- **Validation, NUL Safety & Error Mapping:** Flag raw `@hono/zod-validator` instead of `validate()`, manual `c.json({ error })` responses instead of `../lib/errors` subclasses, Postgres-bound strings missing `schemas/text.ts` NUL checks, or `err.code` inspections that skip `getPgErrorCode(err)`.
- **Queue Failures:** Flag ingestion paths that leave rows stuck in flight when enqueueing fails instead of settling via `enqueueOrFail`.

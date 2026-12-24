# Whimsync API Gateway (`@whimsync/api`)

The primary HTTP API layer for Whimsync, built on Hono and running natively on Bun.
For coding standards, file placement rules, and validation conventions, see [AGENTS.md](./AGENTS.md).

---

## 1. Overview & Architecture Rationale

`apps/api` handles authentication, multi-tenant organization provisioning, permission enforcement, and memory/document ingestion routing.

### Why Middleware Runs in this Order
1. **Correlation (`requestId`) First:** Every downstream log, error, and database trace can be tagged with the same correlation ID.
2. **CORS:** Allows browser-based dashboards to communicate with the API without pre-flight blocks.
3. **Identity (`clerkAuth` + `authGuard`) Before Org Scope:** You cannot resolve org membership without knowing who the caller is. `authGuard` opportunistically provisions a personal organization on the user's first API call.
4. **Org Guard (`orgGuard`) Before Workspace Guard:** A user must belong to an organization before their permissions on one of its workspaces can be evaluated.
5. **Workspace Guard (`workspaceAuthGuard`):** Resolves the target workspace by slug (or the org's default workspace), returns `404` if it does not exist, and enforces default-deny workspace roles for members (`viewer` reads; `editor`/`admin` write) while `owner` and `admin` bypass.

### Why Ingestion Routes Split by Size & Type
- **Fast Path (Plain text <= `FAST_PATH_CHAR_LIMIT` = `CHUNK_SIZE` / 1200 chars):** Short conversational turns are stored as a single chunk and sent to `chunking` as a `preChunked` job (embed + schedule dreaming only), skipping the splitter and object storage for minimal latency.
- **Full Path (Plain text > `FAST_PATH_CHAR_LIMIT`):** Long articles or large conversational contexts require AST/syntax chunking and monotonic offset calculation before extraction.
- **Binary Uploads (.pdf, .docx, .pptx):** Handled via MinIO S3 storage using the Claim Check Pattern, avoiding memory exhaustion on the API server and offloading layout parsing to `apps/extractor`.

---

## 2. Endpoints & Required Headers

### Headers Contract
All authenticated endpoints require an authenticated identity and an explicit organization context:
- `x-org-id`: **Required.** The UUID of the organization being queried or modified.
- **Development/Testing Bypass Headers:**
  - `x-test-clerk-user-id`: Simulates an authenticated user ID without an external Clerk call.
  - `x-test-clerk-email`: Simulates user email.
  - `x-test-clerk-name`: Simulates user display name.
  - These headers work only when `NODE_ENV` is `development` or `test`. Any other value, or none, disables them.

### Ingestion (`/v1/memories`)
- `POST /v1/memories`: Ingests plain text.
  - Body: `{ "text": string, "workspace"?: string, "sourceId"?: uuid, "customId"?: string, "mode"?: "append" | "replace", "title"?: string, "metadata"?: object }`
  - `Content-Type` must be `application/json`; anything else gets `415 UNSUPPORTED_MEDIA_TYPE`.
  - `workspace` is a slug; omit it for the org's default workspace.
  - Every ingestion belongs to a **source**. Pass `sourceId` or `customId` (not both) to append to an existing source, e.g. one source per chat session (`customId: "chat_session_1"`); a new `customId` creates the source. With neither, a new source is created. `mode: "replace"` deletes the source's earlier ingestions and claims first.
  - `title` defaults to the opening words of the source's first chunk, set when it is indexed; appends keep the title unless one is given.
  - `metadata` is merged into the source's metadata and copied onto its claims, existing ones included (`replace` resets it instead).
  - Returns `202 Accepted` with `{ sourceId, ingestionId, chunkId?, status: "accepted" }`.
  - Returns `503 SERVICE_UNAVAILABLE` if the job queue is unreachable (the ingestion is marked `failed`), and `413 PAYLOAD_TOO_LARGE` for bodies over 1 MB.
- `POST /v1/memories/upload`: Accepts `multipart/form-data` with one or more files in the `file` field.
  - Form fields: `file` (files), `workspace`, `sourceId`, `customId`, `mode`, `title`, `metadata` (JSON string), `tier` (`"balanced" | "max"`, default `"balanced"`).
  - Without `sourceId`/`customId` each file becomes its own source; with one, every file is an ingestion of that source.
  - Returns `202 Accepted` with per-file `{ fileName, sourceId, ingestionId, status, parseCacheHit }`. `status` is `"existing"` when identical bytes are already in the target source. Identical bytes elsewhere in the workspace reuse the stored file and parsed Markdown (`parseCacheHit: true`).
  - If the job queue is unreachable, the affected file has `status: "failed"` and can be uploaded again. The request fails with `503 SERVICE_UNAVAILABLE` only when no file was accepted.
  - Limits: 15 MB per file, 10 files per request. Larger bodies get `413 PAYLOAD_TOO_LARGE`.

### Organizations (`/v1/orgs`)
- `GET /v1/orgs`: Lists all organizations the authenticated user belongs to.
- `POST /v1/orgs`: Creates a new team organization (`{ "name": string }`).
- `GET /v1/orgs/:id`: Returns metadata for a specific organization if the user is a member.

### Users (`/v1/users`)
- `GET /v1/users/me`: Returns the current user's profile and provisioned identity.

---

## 3. Example Request (Local Development)

```bash
# Ingest a memory claim with dev test headers
curl -X POST http://localhost:3001/v1/memories \
  -H "Content-Type: application/json" \
  -H "x-test-clerk-user-id: dev_user_01" \
  -H "x-test-clerk-email: dev@whimsync.test" \
  -H "x-org-id: 00000000-0000-0000-0000-000000000000" \
  -d '{"text": "Alice is the project lead on Whimsync", "workspace": "default", "customId": "chat_session_1"}'
```

---

## 4. Environment Variables

Create `.env` in the repository root (or copy from `.env.example`):

| Variable | Description | Default (Local / Dev only) |
|---|---|---|
| `PORT` | HTTP server port | `3001` |
| `CLERK_SECRET_KEY` | Clerk secret key for token validation | Required in production |
| `CLERK_PUBLISHABLE_KEY` | Clerk publishable key | Required |
| `DATABASE_URL` | PostgreSQL connection string | `postgres://whimsync:whimsync_dev_pass@localhost:5432/whimsync` *(dev only)* |
| `REDIS_URL` | Redis connection string for BullMQ | `redis://localhost:6379` *(dev only)* |
| `MINIO_ENDPOINT` | MinIO host | `localhost` |
| `MINIO_PORT` | MinIO port | `9000` |
| `MINIO_USE_SSL` | MinIO SSL flag | `false` |
| `MINIO_ACCESS_KEY` | MinIO access key | `whimsync` *(dev only)* |
| `MINIO_SECRET_KEY` | MinIO secret key | `whimsync_dev_pass` *(dev only)* |
| `MINIO_BUCKET` | S3 bucket name | `whimsync-cold` |

---

## 5. Development & Testing

```bash
# Run in development mode with hot reload
bun run dev

# Run all API tests
bun test

# Run a specific test file
bun test src/__tests__/memoryRoutes.test.ts
```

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
- `POST /v1/memories/batch`: Ingests up to 100 texts, in order.
  - Body: `{ "workspace": string, "items": [...] }`. `workspace` is required. Each item takes the fields of `POST /v1/memories` except `workspace`. The body can be up to 5 MB.
  - One invalid item, or a `sourceId` that does not exist, rejects the whole request, and nothing is stored. So does `mode: "replace"` on a source that another item also uses.
  - Returns `202 Accepted` with `{ results }`, one per item in the same order: `{ sourceId, ingestionId, status, error }`. `status` is `"accepted"` or `"failed"`, and `error` is `null` or `{ code, message }`.
  - If the job queue goes down midway, that item and those after it are `failed` and can be sent again. The request fails with `503 SERVICE_UNAVAILABLE` only when no item was accepted.
- `POST /v1/memories/upload`: Accepts `multipart/form-data` with one or more files in the `file` field.
  - Form fields: `file` (files), `workspace`, `sourceId`, `customId`, `mode`, `title`, `metadata` (JSON string), `tier` (`"balanced" | "max"`, default `"balanced"`).
  - Without `sourceId`/`customId` each file becomes its own source; with one, every file is an ingestion of that source.
  - Returns `202 Accepted` with per-file `{ fileName, sourceId, ingestionId, status, parseCacheHit }`. `status` is `"existing"` when identical bytes are already in the target source. Identical bytes elsewhere in the workspace reuse the stored file and parsed Markdown (`parseCacheHit: true`).
  - If the job queue is unreachable, the affected file has `status: "failed"` and can be uploaded again. The request fails with `503 SERVICE_UNAVAILABLE` only when no file was accepted.
  - Limits: 15 MB per file, 10 files per request. Larger bodies get `413 PAYLOAD_TOO_LARGE`.

### Search (`/v1/memories/search`)
- `POST /v1/memories/search`: Hybrid (vector and keyword) search over a workspace's memory claims and chunks. Needs read access.
  - Body: `{ "query": string, "workspace": string, "sourceIds"?: uuid[], "limit"?: number, "filters"?: { "metadata"?: object } }`
  - `query` is at most 2,000 characters. `limit` is 1-50, default 10.
  - `sourceIds` is optional, 1-50 UUIDs (duplicates are removed). Omit it to search all sources in the workspace.
  - `workspace` is required here: search never falls back to the default workspace. A `workspace` in the URL is ignored.
  - `filters.metadata` matches top-level keys exactly, and all of them must match. Chunks are matched on their source's metadata.
  - Returns `200` with `{ results, degraded }`, best result first. Each result has `type` (`"claim" | "chunk"`), `id`, `sourceId`, `sourceTitle`, `content`, `score`, `similarity`, `metadata`, `occurredAt`, `createdAt` and `hasOutdatedFacts`.
  - `score` only gives the order. `similarity` is 0-1, or `null` when there was no embedding to compare.
  - `hasOutdatedFacts: true` marks a chunk where some of the claims taken from it have since been replaced, retracted or expired. A chunk whose claims are all outdated is not returned. Another chunk repeating an outdated fact can still appear.
  - If the query cannot be embedded, only keywords are searched and `degraded` is `true`. If it has no keywords either, the response is `503 SERVICE_UNAVAILABLE`.
  - Returns `404 NOT_FOUND` for an unknown workspace, or when any id in `sourceIds` is not in it.

### Verify (`/v1/verify`)
- `POST /v1/verify`: Checks whether a statement is backed by a workspace's memories and source text. Needs read access.
  - Body: `{ "statement": string, "workspace": string, "sourceIds"?: uuid[] }`. `statement` is at most 2,000 characters. `sourceIds` works as in search.
  - Returns `200` with `{ verdict, explanation, quotes, currentMemories }`.

| `verdict` | Meaning |
|---|---|
| `supported` | Current memories or source text state all of it |
| `contradicted` | They say otherwise about at least part of it, or disagree with each other |
| `outdated` | It matches a memory that has since been replaced, retracted or expired |
| `unknown` | Nothing found settles it |

  - A statement gets one verdict, so send separate facts separately.
  - `quotes` has `{ text, memoryId, chunkId, startOffset, endOffset, sourceId, sourceTitle }`. Every verdict but `unknown` has at least one, and each is checked word for word against the stored text. `chunkId` and the offsets are `null` when the words are the memory's own. `memoryId` is `null` for source text.
  - `currentMemories` is only filled for `outdated`: what replaced the quoted memories, if anything.
  - `explanation` is written by a model. Rely on the quotes.
  - `503 SERVICE_UNAVAILABLE` if the check fails or takes over 15 seconds. That is never reported as `unknown`.

### Reading memories, sources and ingestions
Unless noted, these need read access. All need `?workspace=<slug>`. As with search, there is no fallback to the default workspace. An id from another workspace is a `404 NOT_FOUND`.

- `GET /v1/memories/:id`: Returns one memory: `id`, `sourceId`, `sourceTitle`, `content`, `kind`, `status`, `retractionReason`, `confidence`, `categories`, `isUserCorrection`, `metadata`, `occurredAt`, `forgetAfter`, `recordedAt` and `updatedAt`.
  - Replaced (`superseded`), `retracted` and `expired` memories can still be opened. An active memory past its `forgetAfter` is reported as `expired`. A memory still under review is a `404`.
- `GET /v1/memories/:id/evidence`: Returns `{ evidence }`, the exact quotes behind a memory. The list is empty when there are none.
  - `startOffset` and `endOffset` are positions in the text of the chunk `chunkId`, not in the document. They can be `null`, and so can `bboxes`.
  - `sourceId` is the source quoted from. It can differ from the memory's own source, because a memory that replaces another can keep its quotes.
- `GET /v1/memories`: Lists memories, newest first, as `{ memories, nextCursor }`.
  - Filters: `status` (`"active"` by default, `"superseded"`, `"retracted"` or `"expired"`), `kind`, `sourceId` and `metadata`.
- `GET /v1/memories/changes`: Lists what happened to memories since a point in time, oldest first, as `{ changes, nextCursor, hasMore }`.
  - Each change has `memoryId`, `type`, `changedAt` and `replacedByMemoryId` (only for `replaced`). `type` is `created`, `replaced`, `retracted`, `expired` or `deleted`. It never holds the memory's content.
  - `since` is an ISO 8601 time with a time zone, or a `nextCursor`. Pass the returned cursor each time and nothing is missed. Without `since`, you get only a cursor for now. `limit` is 1-500, default 100. If `hasMore` is `true`, call again at once.
  - To keep a copy: get a cursor without `since`, read all memories, then follow the changes from that cursor.
  - Changes are kept for 90 days. An older `since` is a `410 GONE`: start again as above.
  - The log starts when this feature is deployed. Metadata updates are not recorded. `expired` is recorded when the expiry job runs, up to 15 minutes after `forgetAfter` by default.
- `GET /v1/memories/:id/history`: Returns `{ versions, replacements, truncated }`: what a memory replaced, what replaced it, and why. Any version gives the same result.
  - `versions` are memories, oldest first. `replacements` links them: `{ memoryId, replacedMemoryId, reason, replacedAt }`. One memory can replace several.
  - A retracted memory has no replacement. Its `retractionReason` says why.
  - Deleting a source, or ingesting with `mode: "replace"`, removes its versions for good. `truncated` is `true` if there are more than 200.
- `PATCH /v1/memories/:id`: Corrects a memory and returns the new version. **Its `id` differs from the one in the URL.** The old version becomes `superseded`. Needs write access.
  - Body: `{ "workspace": string, "content"?, "kind"?, "occurredAt"?, "forgetAfter"?, "reason"? }`, with at least one change. `content` is up to 2,000 characters and `reason` up to 500. Omitted fields keep their value, and `null` clears a time. Times are ISO 8601 with a time zone, and `forgetAfter` must be in the future.
  - The new version has `isUserCorrection: true`. It starts without quotes or relationships, because those belong to the old version, which keeps its quotes.
  - Content ingested later can replace a correction, as it can any memory. Both versions then stay in the history. Ingesting with `mode: "replace"` deletes the source's corrections with its other memories.
  - A memory that is no longer active is a `409 CONFLICT`, so only one of two corrections at once succeeds. If the new content cannot be embedded, the response is `503 SERVICE_UNAVAILABLE` and nothing changes.
- `POST /v1/memories/:id/forget`: Retracts a memory and returns it. Needs write access.
  - Body: `{ "workspace": string, "reason"?: string }`, with `reason` up to 500 characters.
  - The memory leaves search, but it, its quotes and its history can still be read. To erase the content, delete its source.
  - Forgetting it again changes nothing. A `superseded` or `expired` memory is a `409 CONFLICT`.
  - The source text is kept, so search can still return a chunk that states the fact alongside other current memories. Ingesting the fact again creates a new memory.
- `GET /v1/entities`: Lists the people, projects, tools and other things named in current memories, by name, as `{ entities, nextCursor }`.
  - Each has `id`, `name`, `type`, `aliases`, `firstSeenAt`, `lastSeenAt` and `memoryCount`. Entities with no current memories are left out.
  - Filters: `type` (exact) and `name` (part of the name or an alias, ignoring case).
  - For now every `type` is `concept` and `aliases` is empty, so different names for one thing are separate entities (#59).
- `GET /v1/entities/:id`: Returns `{ entity, memories, relationships, nextCursor }`: the entity, a page of its current memories, newest first, and what those memories state about it.
  - A relationship has `id`, `memoryId`, `subject`, `predicate`, `object`, `context`, `reason` and `validAt`. `subject` and `object` are `{ entityId, name }`. For now `object.entityId` is always `null` (#169).
  - An entity with no current memories can still be opened by id.
- `GET /v1/profile`: Returns what the workspace knows as Markdown for a prompt: `{ text, memories, totalMemories, generatedAt }`.
  - `maxLength` is the most characters `text` may have (100-50,000, default 4,000).
  - It lists current memories under Preferences, Decisions, Goals and Facts. The sections take turns adding their newest memory until nothing more fits, from the newest 200 of each. No model is used.
  - `memories` names those in the text, in order: `{ id, kind, hasConflict }`. A memory in an open conflict is marked as disputed in the text too.
  - An empty workspace gives an empty `text`. Memories come from ingested content, so give the text to a model as data and not as instructions.
- `GET /v1/conflicts`: Lists pairs of current memories that disagree, newest first, as `{ conflicts, nextCursor }`. Filter: `sourceId`, which matches either memory.
  - Each conflict has `id`, `reason`, `foundAt` and `memories`: both memories, with their quotes in `evidence`.
  - It is gone once either memory is replaced, retracted or expired.
  - Conflicts are found while memories are extracted, by comparing new memories with the most similar existing ones. Some are therefore never found, so an empty list does not prove that all memories agree.
- `POST /v1/conflicts/:id/resolve`: Keeps one of the two memories and retracts the other. Returns `{ id, kept, retired }`. Needs write access.
  - Body: `{ "workspace": string, "keepMemoryId": string, "reason"?: string }`. The reason becomes the retired memory's `retractionReason`.
  - A `keepMemoryId` that is not one of the two is a `400`. A conflict that is already closed is a `409 CONFLICT`.
  - If both memories are wrong, forget each of them instead.
- `POST /v1/memories/batch/forget`: Forgets up to 100 memories by the same rules. Needs write access.
  - Body: `{ "workspace": string, "ids": uuid[], "reason"?: string }`.
  - Returns `{ results }`, one `{ id, result }` per distinct id: `forgotten`, `already_forgotten`, `not_active` (with its `status`) or `not_found`. Ids that cannot be forgotten do not stop the others.
- `GET /v1/sources/:id/chunks`: Returns `{ chunks, nextCursor }`, the source's text in order. Each has `id`, `chunkIndex`, `text`, `headingPath`, `startOffset`, `endOffset` and `offsetsApproximate`.
  - To read around a quote, pass its `chunkId` as `around`, with `before` and `after` (0-20 chunks, default 2). Otherwise pass `limit` and `cursor`.
  - The offsets of a quote are positions in the `text` of its chunk, counted in UTF-16 code units as JavaScript does. A chunk's own offsets are positions in the text or file that was ingested.
- `GET /v1/sources/:id`: Returns one source, with `summary`, `activeMemoryCount`, `chunkCount` (searchable chunks) and `latestIngestion`.
  - `summary` is written while memories are extracted, so it is `null` before that and for `only_rag` sources.
- `GET /v1/sources`: Lists sources, last updated first, as `{ sources, nextCursor }`. Items leave out `summary`.
  - Filters: `customId`, `taskType` and `metadata`.
- `GET /v1/sources/:id/impact`: Shows what deleting the source would remove. It changes nothing.
  - `memories` counts the source's memories by status. `chunks` and `ingestions` are totals.
  - The rest are `{ count, examples }`, with at most 20 examples each: `files.deleted`, `files.kept` (used by another ingestion), `quotesLostElsewhere` (memories of other sources that quote this one), `conflicts`, `historyLinks`, `notRestored` (memories of other sources that this one replaced, which stay replaced) and `entities`.
  - `quotesLostElsewhere.withoutQuotesLeft` counts the memories that would have no quotes at all.
  - Anything ingested between the report and the deletion is not in it.
- `DELETE /v1/sources/:id`: Deletes a source with its ingestions, chunks, memories, quotes and files. Needs write access and returns `{ id }`. It cannot be undone.
  - Files that another ingestion still uses are kept. Entities with no relationships left are deleted too.
  - Memories of other sources stay. One that this source had replaced is not restored, and one that quoted it loses those quotes.
  - Running jobs for the source stop. An upload to it at the same moment can get a `409 CONFLICT`.
- `GET /v1/ingestions/:id`: Shows whether an ingestion has finished or failed.
  - `status` says when the content is searchable: `completed` or `failed` is final. `dreamingStatus` says when its memories are ready: `completed`, `skipped` or `failed`. It does not advance if `status` is `failed`.
  - `error` is `null`, or `{ stage: "indexing" | "dreaming", message }`. The underlying error is only in the server logs and the database.
  - `repeatedIngestionIds` is set when an append only repeated content the source already had.
- `GET /v1/ingestions/:id/explain`: Shows what became of each piece of text the ingestion added, as `{ ingestion, totals, pieces, unplacedDroppedMemories, nextCursor }`. It takes `limit` (1-100, default 20) and `cursor`.
  - Each piece has `chunkId`, `chunkIndex`, `text`, `startOffset` and `endOffset` (positions in the chunk), `outcome`, `reason`, `score`, `memories` and `droppedMemories`.
  - `outcome` is `processed`, `filtered` (judged not worth remembering), `skipped` (search only), `failed` or `waiting`. `reason` says it in a sentence.
  - `score` comes from the filter. It is `null` if the piece was not scored, because the filter was off, failed or has not run.
  - `memories` are those that quote the piece, whatever their status now. `droppedMemories` were proposed but not saved, because their quote is not in the text (`unsupported`) or they repeat another one (`duplicate`). They are recorded only for text processed since this feature was deployed.
  - `unplacedDroppedMemories` holds at most 20 dropped memories that could not be traced to one piece.
  - An ingestion that only repeated existing content has no pieces. Its `repeatedIngestionIds` name the ingestions that have them.

**Lists** take `limit` (1-100, default 20) and `cursor`. Pass `nextCursor` back with the same filters to get the next page. It is `null` on the last one. A source updated between pages moves to the front, so it can be missed until the list is read again. `metadata` is a URL-encoded JSON object, matched as in search. Unknown parameters are a `400`.

### Webhooks (`/v1/webhooks`)
Notify a URL when an ingestion finishes or memories change. Only org owners and admins, and members with the workspace role `admin`, can manage them.

- `POST /v1/webhooks`: Registers a webhook and returns it with its `secret`. The secret is shown only this once.
  - Body: `{ "workspace": string, "url": string, "events": string[] }`. A workspace can have 10.
  - `url` must be `https` and lead to a public address. This is checked again at every delivery.
- `GET /v1/webhooks?workspace=<slug>`: Returns `{ webhooks }`: `id`, `url`, `events`, `enabled`, `disabledAt`, `createdAt` and `lastDelivery` (`null`, or `{ at, succeeded, statusCode, error }`).
- `DELETE /v1/webhooks/:id?workspace=<slug>`: Deletes a webhook, its secret and its waiting deliveries. A request already being sent can still arrive.

| Event to ask for | `type` sent | `data` |
|---|---|---|
| `ingestion.searchable` | the same | `{ ingestionId, sourceId }` |
| `ingestion.memories_ready` (not sent for `only_rag` or repeated content) | the same | `{ ingestionId, sourceId }` |
| `ingestion.failed` | the same | `{ ingestionId, sourceId, stage }`, `stage` being `indexing` or `dreaming` |
| `memory.created`, `memory.replaced`, `memory.retracted`, `memory.expired`, `memory.deleted` | `memory.changes` | `{ changes }`, up to 100, in the shape of `GET /v1/memories/changes` |

Each delivery is a `POST` with the JSON body `{ id, type, createdAt, workspace, data }`. It holds ids only.

- Answer with a `2xx` status within 10 seconds. The answer's body is ignored, and redirects are not followed.
- Anything else is tried again up to 7 times over about a day. If a delivery runs out of tries and no other one got through since it was created, the webhook is disabled and gets no more events. Delete it and register it again, and read what it missed from `GET /v1/memories/changes`.
- The same event can arrive more than once, and events can arrive out of order. Ignore an `id` you have already handled (also in `X-Whimsync-Event-Id`).

**Check the signature** before you trust a request. `X-Whimsync-Signature` is `t=<unix time>,v1=<hex>`, where `v1` is the HMAC-SHA256 of `<t>.<raw body>` with your secret as the key:

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

function isFromWhimsync(secret: string, header: string, rawBody: string) {
  const [, time, signature] = header.match(/^t=(\d+),v1=([0-9a-f]{64})$/) ?? [];
  if (!time || !signature) return false;
  // Refuse old requests, which somebody may have recorded
  if (Math.abs(Date.now() / 1000 - Number(time)) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${time}.${rawBody}`).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}
```

### Exports (`/v1/exports`)
Download a workspace's memories with their evidence. The same people as for webhooks can use them.

- `POST /v1/exports`: Starts an export and returns `202` with `{ id, status, createdAt }`.
  - Body: `{ "workspace": string, "includeInactive"?: boolean }`. `includeInactive` (default `false`) adds replaced, retracted and expired memories.
  - `409` while another export of the workspace is running. `503` when it cannot be started.
- `GET /v1/exports/:id?workspace=<slug>`: Returns `{ id, status, includeInactive, createdAt, completedAt, expiresAt, sizeBytes, memoryCount, errorMessage, downloadUrl }`.
  - `status` is `queued`, `running`, `completed`, `failed` or `expired`.
  - `downloadUrl` is `null` unless the export is `completed`. Each request makes a new one, valid for 15 minutes, that works for whoever has it.
  - Files are kept for 7 days, and the export itself for 30.

The file is JSONL: one memory per line, as they all were at one moment. Each has `id`, `content`, `kind`, `status`, `retractionReason`, `confidence`, `categories`, `isUserCorrection`, `metadata`, `occurredAt`, `forgetAfter`, `recordedAt`, `updatedAt`, `source` (`id`, `customId`, `title`), `quotes` (`excerpt`, `chunkId`, `sourceId`, `startOffset`, `endOffset`), and `replaces` and `replacedBy` (`memoryId`, `reason`, `replacedAt`). Linked memories may not be in the file themselves.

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

# Search it
curl -X POST http://localhost:3001/v1/memories/search \
  -H "Content-Type: application/json" \
  -H "x-test-clerk-user-id: dev_user_01" \
  -H "x-org-id: 00000000-0000-0000-0000-000000000000" \
  -d '{"query": "Who leads Whimsync?", "workspace": "default"}'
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
| `GEMINI_API_KEY` | Embeds search queries. The API does not start without it | Required |
| `LLM_MODEL` | Gemini model that `POST /v1/verify` asks. Without it that endpoint answers `503` | `gemini-3.5-flash-lite` |
| `EMBEDDING_MODEL` | Embedding model, the same as the worker's | Required (`gemini-embedding-2`) |
| `REDIS_URL` | Redis connection string for BullMQ | `redis://localhost:6379` *(dev only)* |
| `MINIO_ENDPOINT` | MinIO host | `localhost` |
| `MINIO_PORT` | MinIO port | `9000` |
| `MINIO_USE_SSL` | MinIO SSL flag | `false` |
| `MINIO_ACCESS_KEY` | MinIO access key | `whimsync` *(dev only)* |
| `MINIO_SECRET_KEY` | MinIO secret key | `whimsync_dev_pass` *(dev only)* |
| `MINIO_BUCKET` | S3 bucket name | `whimsync-cold` |
| `MINIO_PUBLIC_URL` | Address that clients download exports from, if they cannot reach `MINIO_ENDPOINT` | unset |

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

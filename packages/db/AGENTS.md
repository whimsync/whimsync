# Whimsync Database — Agent Coding Rules (`packages/db`)

Instructions for AI coding agents developing PostgreSQL schemas, migrations, and database queries in `packages/db`.
For schema documentation and connection details, see [README.md](./README.md). The design spec is [`docs/schema.dbml`](./docs/schema.dbml).

---

## 1. Schema Design Commandments
- **Workspace Scope Contract:** Every domain table (`sources`, `ingestions`, `chunks`, `memory_claims`, `memory_relationships`, `entities`, `entity_relationships`) carries non-null `org_id` and `workspace_id` and references `workspaces (id, org_id)` with a composite foreign key.
- **Strict Workspace Isolation:** Edges between rows (claims, entities, chunks) use composite foreign keys that include `workspace_id`, so cross-workspace links are rejected by PostgreSQL. Never add a foreign key that bypasses this.
- **Surrogate Keys:** Use immutable `uuid` primary keys. Human identifiers (`slug`, `custom_id`) are unique columns, never keys.
- **Authorship vs. Ownership:** Author columns (`created_by_user_id`, `granted_by`) use `ON DELETE SET NULL`; ownership (workspace → source → ingestion → chunk, source → claim) uses `ON DELETE CASCADE`.
- **Primary Database Technology:** Use PostgreSQL 16 + `pgvector`. Never introduce SQLite, Neo4j, Qdrant, or MongoDB.
- **Entity Deduplication:** Entities are deduplicated by the unique `(workspace_id, normalized_name)` constraint. Compute `normalized_name` with `normalizeEntityName()` and insert with `ON CONFLICT DO NOTHING`.
- **Typed Values:** Fixed state machines and categories are Postgres enums (`src/schema/enums.ts`). Open-ended LLM labels (`entities.type`, `entity_relationships.predicate`) stay `text`.

---

## 2. Vectors & HNSW Indexing
- Embeddings are stored inline as `vector("embedding", { dimensions: EMBEDDING_DIMENSIONS })` (768) on `memory_claims` and `entities`. There is no separate vectors table.
- HNSW indexes use cosine distance and are partial, so only searchable rows enter the graph:
  ```typescript
  index("memory_claims_embedding_hnsw_idx")
    .using("hnsw", table.embedding.op("vector_cosine_ops"))
    .where(sql`${table.status} = 'active' AND ${table.embedding} IS NOT NULL`)
  ```
- Similarity queries must repeat the index predicate and order by `embedding <=> $query` directly (no `COALESCE`) so the planner can use the index.

---

## 3. Bitemporal Tracking Contract
When modeling relationship edges (`memory_relationships`, `entity_relationships`), always include bitemporal pairs:
- **Event Time (`valid_at`, `invalid_at`):** Real-world time interval when the relationship was true.
- **Transaction Time (`tx_created_at`, `tx_expired_at`):** System belief interval when the database recorded this relationship.

---

## 3a. Memory Change Log
- Every transaction that activates, replaces, retracts, expires or deletes a memory must call `recordMemoryChanges(tx, changes)` (`src/memoryChanges.ts`), as its **last** write. It locks the workspace's log until commit, so that positions follow commit order. Taking row locks after it can deadlock.
- `pending_review` claims are never logged. Entries hold ids only.

---

## 3b. Webhook Events
- The trigger `ingestion_webhook_events` (migration `0018`) queues webhook deliveries when an ingestion's `status` or `dreaming_status` changes. It is not in the Drizzle schema, so change it with a new custom migration (`drizzle-kit generate --custom`).
- `webhook_event` mirrors `WEBHOOK_EVENTS` in `packages/core/src/webhooks`.

---

## 4. Migrations Workflow
- Never manually edit generated migration SQL files in `packages/db/migrations/`.
- To generate new migration files after modifying `src/schema/*.ts`:
  ```bash
  bun run db:generate
  ```
- To apply migrations against the database:
  ```bash
  bun run db:migrate
  ```

---

## Review guidelines

- **Workspace Isolation & Composite FKs:** Flag domain tables or relationship edges missing non-null `org_id`/`workspace_id` or missing composite foreign keys that include `workspace_id`.
- **Partial HNSW Index Compatibility:** Flag vector similarity (`<=>`) queries in `apps/worker` or `apps/api` that omit the partial HNSW predicate (`status = 'active' AND embedding IS NOT NULL`) or wrap `embedding` in `COALESCE`, which silently bypasses the HNSW index.
- **Migrations & Bitemporal Edges:** Flag hand-edited SQL or metadata files in `migrations/`, and verify new relationship tables include `valid_at`, `invalid_at`, `tx_created_at`, and `tx_expired_at`.

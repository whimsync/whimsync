# Whimsync Database Package (`@whimsync/db`)

Authoritative PostgreSQL database models, pgvector indices, and Drizzle ORM migrations shared across `apps/api` and `apps/worker`.

---

## 1. Overview

`packages/db` defines the workspace-scoped multi-tenant schema: sources and their ingestion runs, chunks, memory claims with inline embeddings, evidence citations, and the entity graph. The design spec and rationale live in [`docs/schema.dbml`](./docs/schema.dbml) and [`docs/SCHEMA_REDESIGN.md`](./docs/SCHEMA_REDESIGN.md).

---

## 2. Table Schemas (`src/schema/`)

- **`enums.ts`:** Postgres enums (`org_role`, `workspace_role`, `ingestion_status`, `claim_kind`, `claim_status`, `memory_relation`, ...).
- **`auth.ts` (`users`):** Provider-agnostic user profiles (Clerk ID in hosted mode). Email is unique case-insensitively.
- **`orgs.ts`:**
  - `orgs`: Tenant organization boundary.
  - `org_memberships`: User memberships (`org_role`), at most one `owner` per org.
  - `workspaces`: Isolation units within an org, addressed by `(org_id, slug)`; one `is_default` workspace per org.
  - `workspace_permissions`: Per-member `workspace_role` (`viewer`, `editor`, `admin`); only grantable to members of the same org.
- **`sources.ts`:**
  - `sources`: Persistent containers (a file, note or chat session) with optional per-workspace `custom_id` and source-level `metadata`.
  - `ingestions`: Individual `create` / `append` / `replace` runs against a source (file metadata, storage keys, status, chunk counters).
- **`memories.ts`:**
  - `chunks`: Raw, immutable input text chunks of an ingestion with monotonic character offsets.
  - `memory_claims`: Extracted facts, preferences, decisions and goals owned by a source, with an inline `embedding vector(768)`.
  - `memory_relationships`: Bitemporal semantic edges between claims of one workspace.
  - `evidence`: Character offset and bounding-box citations linking claims to chunks.
- **`entities.ts`:**
  - `entities`: Canonical entities deduplicated per `(workspace_id, normalized_name)`.
  - `entity_relationships`: Bitemporal subject-predicate-object-context quintuplets grounded in a claim.

Every child table carries `(org_id, workspace_id)` and references `workspaces (id, org_id)` through a composite foreign key, so rows can never point across orgs or workspaces.

---

## 3. Database Commands

Run these commands from the repository root:

```bash
# Generate SQL migrations from schema changes
bun run db:generate

# Execute pending migrations against target database
bun run db:migrate

# Push schema directly to database (development prototyping)
bun run db:push

# Launch Drizzle Studio web GUI
bun run db:studio
```

---

## 4. Connection Configuration

Configured via `DATABASE_URL` in root `.env`:
```env
DATABASE_URL=postgres://whimsync:whimsync_dev_pass@localhost:5432/whimsync
```
The Docker Postgres container (`paradedb/paradedb:0.28.0-pg16`) ships `pgvector` and ParadeDB `pg_search`; migrations enable the `vector` and `pg_search` extensions.

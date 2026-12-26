import path from "node:path";
import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { PgDialect } from "drizzle-orm/pg-core";
import { PostgresJsSession } from "drizzle-orm/postgres-js";
import { queryClient } from "./client";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const migrationsFolder = path.resolve(__dirname, "../migrations");

async function runMigrations() {
  console.log("Starting Whimsync database migration runner...");
  try {
    console.log(
      "1. Ensuring pgvector extension exists ('CREATE EXTENSION IF NOT EXISTS vector')...",
    );
    await queryClient`CREATE EXTENSION IF NOT EXISTS vector;`;
    console.log("pgvector extension verified/created.");

    console.log(
      `2. Applying Drizzle schema migrations from: ${migrationsFolder}...`,
    );
    const config = { migrationsFolder };
    const migrations = readMigrationFiles(config);
    // 0015 rebuilds both enums via text. PostgreSQL cannot retype the
    // active-only index predicates, including the custom ParadeDB index.
    // Run these steps inside Drizzle's transaction, only when 0015 is pending.
    const cleanup = migrations.find((m) => m.folderMillis === 1798276289658);
    if (cleanup) {
      cleanup.sql.unshift(
        `CREATE TEMP TABLE claim_index_ddl ON COMMIT DROP AS
          SELECT indexdef FROM pg_indexes WHERE schemaname = 'public'
          AND tablename = 'memory_claims' AND indexname IN
          ('memory_claims_due_idx','memory_claims_embedding_hnsw_idx','memory_claims_bm25_idx')`,
        "DROP INDEX memory_claims_due_idx, memory_claims_embedding_hnsw_idx, memory_claims_bm25_idx",
        "DELETE FROM memory_relationships WHERE relation IN ('EXTENDS', 'SUPPORTS', 'MENTIONS')",
      );
      cleanup.sql.push(`DO $$ DECLARE ddl text; BEGIN
        FOR ddl IN SELECT indexdef FROM claim_index_ddl LOOP EXECUTE ddl; END LOOP;
      END $$`);
    }
    const dialect = new PgDialect();
    const session = new PostgresJsSession<
      typeof queryClient,
      Record<string, never>,
      Record<string, never>
    >(queryClient, dialect, undefined);
    await dialect.migrate(migrations, session, config);
    console.log("Database migrations completed successfully!");
  } catch (err) {
    console.error("Migration failed:", err);
    process.exit(1);
  } finally {
    await queryClient.end();
  }
}

runMigrations();

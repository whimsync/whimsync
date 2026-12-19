-- One slice per existing chunk, covering all of its text. Offsets are
-- JavaScript string indices, so characters outside the BMP count twice.
INSERT INTO "ingestion_chunks" (
  "source_id", "ingestion_id", "chunk_id",
  "chunk_start_offset", "chunk_end_offset",
  "task_type", "dream_status", "dream_score", "dream_pending_at",
  "created_at", "updated_at"
)
SELECT
  c."source_id", c."ingestion_id", c."id",
  0,
  2 * char_length(c."raw_text")
    - char_length(regexp_replace(c."raw_text", '[\U00010000-\U0010FFFF]', '', 'g')),
  i."task_type", c."dream_status", c."dream_score",
  CASE WHEN c."dream_status" = 'pending' THEN c."created_at" END,
  c."created_at", c."updated_at"
FROM "chunks" c
JOIN "ingestions" i ON i."id" = c."ingestion_id";--> statement-breakpoint
UPDATE "sources" s SET "task_type" = latest."task_type"
FROM (
  SELECT DISTINCT ON ("source_id") "source_id", "task_type"
  FROM "ingestions"
  ORDER BY "source_id", "created_at" DESC, "id" DESC
) latest
WHERE latest."source_id" = s."id";--> statement-breakpoint
-- `chunk_index` restarted at 0 per ingestion; make it one sequence per source.
-- Two steps: the old per-ingestion unique key is checked row by row.
UPDATE "chunks" c SET "chunk_index" = 1000000000 + ordered."position"
FROM (
  SELECT c2."id", row_number() OVER (
    PARTITION BY c2."source_id"
    ORDER BY i."created_at", i."id", c2."chunk_index"
  ) - 1 AS "position"
  FROM "chunks" c2
  JOIN "ingestions" i ON i."id" = c2."ingestion_id"
) ordered
WHERE ordered."id" = c."id";--> statement-breakpoint
UPDATE "chunks" SET "chunk_index" = "chunk_index" - 1000000000;

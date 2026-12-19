ALTER TABLE "chunks" DROP CONSTRAINT "chunks_ingestion_chunk_key";--> statement-breakpoint
ALTER TABLE "chunks" DROP CONSTRAINT "fk_chunks_ingestion";
--> statement-breakpoint
DROP INDEX "chunks_source_dream_status_idx";--> statement-breakpoint
ALTER TABLE "chunks" DROP COLUMN "ingestion_id";--> statement-breakpoint
ALTER TABLE "chunks" DROP COLUMN "dream_status";--> statement-breakpoint
ALTER TABLE "chunks" DROP COLUMN "dream_score";--> statement-breakpoint
ALTER TABLE "chunks" ADD CONSTRAINT "chunks_source_chunk_key" UNIQUE("source_id","chunk_index");

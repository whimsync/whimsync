CREATE TABLE "ingestion_chunks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source_id" uuid NOT NULL,
	"ingestion_id" uuid NOT NULL,
	"chunk_id" uuid NOT NULL,
	"chunk_start_offset" integer NOT NULL,
	"chunk_end_offset" integer NOT NULL,
	"task_type" "task_type" NOT NULL,
	"dream_status" "chunk_dream_status" NOT NULL,
	"dream_score" real,
	"dream_pending_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ingestion_chunks_ingestion_chunk_key" UNIQUE("ingestion_id","chunk_id"),
	CONSTRAINT "ingestion_chunks_offsets_check" CHECK ("ingestion_chunks"."chunk_start_offset" >= 0 AND "ingestion_chunks"."chunk_end_offset" >= "ingestion_chunks"."chunk_start_offset")
);
--> statement-breakpoint
ALTER TABLE "sources" ADD COLUMN "task_type" "task_type" DEFAULT 'memory' NOT NULL;--> statement-breakpoint
ALTER TABLE "sources" ADD COLUMN "content_hash" text;--> statement-breakpoint
ALTER TABLE "ingestion_chunks" ADD CONSTRAINT "fk_ingestion_chunks_ingestion" FOREIGN KEY ("ingestion_id","source_id") REFERENCES "public"."ingestions"("id","source_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingestion_chunks" ADD CONSTRAINT "fk_ingestion_chunks_chunk" FOREIGN KEY ("chunk_id","source_id") REFERENCES "public"."chunks"("id","source_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ingestion_chunks_chunk_idx" ON "ingestion_chunks" USING btree ("chunk_id");--> statement-breakpoint
CREATE INDEX "ingestion_chunks_source_dream_status_idx" ON "ingestion_chunks" USING btree ("source_id","dream_status");

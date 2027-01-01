ALTER TABLE "dropped_claims" DROP CONSTRAINT "dropped_claims_ingestion_chunk_id_ingestion_chunks_id_fk";
--> statement-breakpoint
ALTER TABLE "webhook_deliveries" DROP CONSTRAINT "webhook_deliveries_webhook_id_webhooks_id_fk";
--> statement-breakpoint
ALTER TABLE "dropped_claims" ADD CONSTRAINT "fk_dropped_claims_slice" FOREIGN KEY ("ingestion_chunk_id","source_id") REFERENCES "public"."ingestion_chunks"("id","source_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "fk_webhook_deliveries_webhook" FOREIGN KEY ("webhook_id","workspace_id") REFERENCES "public"."webhooks"("id","workspace_id") ON DELETE cascade ON UPDATE no action;
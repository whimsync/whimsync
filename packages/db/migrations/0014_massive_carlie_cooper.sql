ALTER TYPE "public"."claim_status" ADD VALUE 'retracted' BEFORE 'deleted';--> statement-breakpoint
ALTER TYPE "public"."claim_status" ADD VALUE 'expired' BEFORE 'deleted';--> statement-breakpoint
ALTER TABLE "memory_claims" ADD COLUMN "retraction_reason" text;--> statement-breakpoint
CREATE INDEX "memory_claims_due_idx" ON "memory_claims" USING btree ("forget_after","id") WHERE "memory_claims"."status" = 'active' AND "memory_claims"."forget_after" IS NOT NULL;

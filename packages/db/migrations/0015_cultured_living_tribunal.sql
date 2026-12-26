ALTER TABLE "memory_claims" ALTER COLUMN "status" SET DATA TYPE text;--> statement-breakpoint
ALTER TABLE "memory_claims" ALTER COLUMN "status" SET DEFAULT 'pending_review'::text;--> statement-breakpoint
DROP TYPE "public"."claim_status";--> statement-breakpoint
CREATE TYPE "public"."claim_status" AS ENUM('pending_review', 'active', 'superseded', 'retracted', 'expired');--> statement-breakpoint
ALTER TABLE "memory_claims" ALTER COLUMN "status" SET DEFAULT 'pending_review'::"public"."claim_status";--> statement-breakpoint
ALTER TABLE "memory_claims" ALTER COLUMN "status" SET DATA TYPE "public"."claim_status" USING "status"::"public"."claim_status";--> statement-breakpoint
ALTER TABLE "memory_relationships" ALTER COLUMN "relation" SET DATA TYPE text;--> statement-breakpoint
DROP TYPE "public"."memory_relation";--> statement-breakpoint
CREATE TYPE "public"."memory_relation" AS ENUM('UPDATES', 'CONTRADICTS', 'DERIVES');--> statement-breakpoint
ALTER TABLE "memory_relationships" ALTER COLUMN "relation" SET DATA TYPE "public"."memory_relation" USING "relation"::"public"."memory_relation";

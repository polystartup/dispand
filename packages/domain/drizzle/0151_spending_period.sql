ALTER TABLE "spending" DROP CONSTRAINT "spending_period_key";--> statement-breakpoint
ALTER TABLE "spending" ADD COLUMN "period" text;--> statement-breakpoint
ALTER TABLE "spending_calls" ADD COLUMN "stem" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "spending" ADD CONSTRAINT "spending_period_key" UNIQUE NULLS NOT DISTINCT("workspace_id","scope","agent_id","trigger_id","person_id","run_id","period","period_start");--> statement-breakpoint
ALTER TABLE "spending" ADD CONSTRAINT "spending_period_check" CHECK ("spending"."period" in ('day', 'month')) NOT VALID;--> statement-breakpoint
UPDATE "spending_calls" SET "stem" = true WHERE "person_id" IS NOT NULL;
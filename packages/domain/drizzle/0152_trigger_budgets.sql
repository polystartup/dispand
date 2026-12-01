ALTER TABLE "runs" ADD COLUMN "job_trigger_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "job_trigger_name" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "job_limit_cents" bigint;--> statement-breakpoint
ALTER TABLE "spending_limits" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "spending_limits" ADD COLUMN "ends_at" timestamp with time zone;--> statement-breakpoint
UPDATE "runs" SET "job_trigger_id" = "runs"."trigger_id", "job_trigger_name" = "triggers"."name" FROM "triggers" WHERE "triggers"."id" = "runs"."trigger_id";
ALTER TABLE "workflows" DROP CONSTRAINT "workflows_access_check";--> statement-breakpoint
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_access_check" CHECK ("workflows"."access" in ('private', 'workspace', 'custom'));--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "private_start" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Before Custom workflows, only a Private one kept itself as a limit of its runs.
UPDATE "runs" SET "private_start" = true WHERE EXISTS (SELECT 1 FROM "run_limits" WHERE "run_limits"."run_id" = "runs"."id" AND "run_limits"."item_type" = 'workflow');

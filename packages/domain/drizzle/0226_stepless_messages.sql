ALTER TABLE "artifacts" ALTER COLUMN "step_run_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ALTER COLUMN "step_run_id" DROP NOT NULL;
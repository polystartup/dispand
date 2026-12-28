ALTER TABLE "runners" ADD COLUMN "open_sessions" jsonb;--> statement-breakpoint
ALTER TABLE "step_runs" DROP COLUMN "tools_running";

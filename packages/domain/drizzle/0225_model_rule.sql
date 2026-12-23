ALTER TABLE "agents" ADD COLUMN "model_rule" jsonb;--> statement-breakpoint
ALTER TABLE "step_runs" ADD COLUMN "matched" jsonb;
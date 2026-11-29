ALTER TABLE "step_runs" ADD COLUMN "input_tokens" bigint;--> statement-breakpoint
ALTER TABLE "step_runs" ADD COLUMN "output_tokens" bigint;--> statement-breakpoint
ALTER TABLE "step_runs" ADD COLUMN "cache_read_tokens" bigint;--> statement-breakpoint
ALTER TABLE "step_runs" ADD COLUMN "cache_write_tokens" bigint;
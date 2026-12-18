DROP INDEX "events_writer_idx";--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "actor_run_id" text GENERATED ALWAYS AS ("actor"->>'runId') STORED;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "cause_item_id" text GENERATED ALWAYS AS ("cause"->>'itemId') STORED;--> statement-breakpoint
ALTER TABLE "step_runs" ADD COLUMN "resume_ended" boolean GENERATED ALWAYS AS (("resume_after_session"->>'ended')::boolean) STORED;--> statement-breakpoint
ALTER TABLE "step_runs" ADD COLUMN "pending_kind" text GENERATED ALWAYS AS ("pending_action"->>'kind') STORED;--> statement-breakpoint
ALTER TABLE "step_runs" ADD COLUMN "pending_paused" text GENERATED ALWAYS AS ("pending_action"->>'paused') STORED;--> statement-breakpoint
CREATE INDEX "events_writer_idx" ON "events" USING btree ("actor_run_id") WHERE "events"."processed_at" is null;
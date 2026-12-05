ALTER TABLE "chat_queue" ADD COLUMN "steer_turn" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "input" integer;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "carried_in" integer;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "input" integer;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "carried_in" integer;--> statement-breakpoint
ALTER TABLE "step_runs" ADD COLUMN "inputs_numbered" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "step_runs" ADD COLUMN "inputs_received" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "step_runs" ADD COLUMN "start_input" integer;--> statement-breakpoint
ALTER TABLE "step_runs" ADD COLUMN "carry_from" integer;--> statement-breakpoint
-- A runner session started before input numbers (protocol 43): its start, already delivered, is its first number, received; what was delivered since rode with it. Lost when its runner restarts on 43, it resumes carrying those.
UPDATE "step_runs" SET "inputs_numbered" = 1, "inputs_received" = 1, "start_input" = 1 WHERE "session_id" IS NOT NULL AND "start_delivered_at" IS NOT NULL AND "runner_id" IS DISTINCT FROM 'cloud' AND "status" IN ('running', 'waiting');--> statement-breakpoint
UPDATE "messages" SET "carried_in" = 1 FROM "step_runs" WHERE "messages"."step_run_id" = "step_runs"."id" AND "step_runs"."start_input" = 1 AND "messages"."role" = 'user' AND "messages"."delivered_at" >= "step_runs"."start_delivered_at";--> statement-breakpoint
UPDATE "questions" SET "carried_in" = 1 FROM "step_runs" WHERE "questions"."session_id" = "step_runs"."session_id" AND "step_runs"."start_input" = 1 AND "questions"."status" = 'answered' AND "questions"."delivered_at" >= "step_runs"."start_delivered_at";

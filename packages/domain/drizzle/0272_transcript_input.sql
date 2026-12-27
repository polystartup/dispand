ALTER TABLE "messages" ADD COLUMN "transcript_input" integer;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "transcript_input" integer;--> statement-breakpoint
ALTER TABLE "step_runs" ADD COLUMN "transcript_lost" boolean DEFAULT false NOT NULL;
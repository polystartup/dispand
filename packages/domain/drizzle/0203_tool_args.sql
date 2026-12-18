ALTER TABLE "messages" ADD COLUMN "args" jsonb;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "ended_at" timestamp with time zone;
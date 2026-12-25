ALTER TABLE "messages" ADD COLUMN "done_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "denied" boolean DEFAULT false NOT NULL;
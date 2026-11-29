ALTER TABLE "messages" ADD COLUMN "written_at" timestamp with time zone;--> statement-breakpoint
-- A message delivered before this column was written then: its delivery is when it was written.
UPDATE "messages" SET "written_at" = "delivered_at" WHERE "role" = 'user' AND "delivered_at" IS NOT NULL;

ALTER TABLE "messages" ADD COLUMN "written_at" timestamp with time zone;--> statement-breakpoint
-- A message delivered before this column: written after it was created and before any answer to it.
-- Its delivered_at may be later than that answer (the former retell marked answered ones delivered when a chat moved).
UPDATE "messages" SET "written_at" = "created_at" WHERE "role" = 'user' AND "delivered_at" IS NOT NULL;

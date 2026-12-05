ALTER TABLE "event_fires" ADD COLUMN "held_by" jsonb;--> statement-breakpoint
ALTER TABLE "poll_items" ADD COLUMN "held_by" jsonb;--> statement-breakpoint
-- The former marker named no budget: cleared, so the scheduler's next look names the one that holds each item.
UPDATE "poll_items" SET "message" = NULL WHERE "message" = '{"key":"spending.waitingForBudget"}';--> statement-breakpoint
UPDATE "event_fires" SET "message" = NULL WHERE "message" = '{"key":"spending.waitingForBudget"}';

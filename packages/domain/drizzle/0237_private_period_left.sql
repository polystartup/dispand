-- What a trigger took in before it was last opened was hidden by that time, at each read. It goes instead, as it does now when a private trigger is opened:
-- its polls, and all of its items but the key that tells one seen before from a new one. No Job starts from any.
DELETE FROM "polls" p USING "triggers" t WHERE t."id" = p."trigger_id" AND p."at" < t."opened_at";--> statement-breakpoint
UPDATE "poll_items" i SET "status" = 'baseline', "content" = '', "message" = NULL, "held_by" = NULL, "content_removed_at" = now()
FROM "triggers" t WHERE t."id" = i."trigger_id" AND i."first_seen" < t."opened_at";--> statement-breakpoint
ALTER TABLE "triggers" DROP COLUMN "opened_at";

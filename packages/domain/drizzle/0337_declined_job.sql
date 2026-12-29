ALTER TABLE "roots" ADD COLUMN "declined_job_id" text;--> statement-breakpoint
ALTER TABLE "take_rows" ADD COLUMN "declined_job_id" text;--> statement-breakpoint
-- Roots a checkpoint declined already: the Job of their last declined checkpoint, while its question is there.
UPDATE "roots" r SET "declined_job_id" = q."run_id" FROM (
  SELECT DISTINCT ON ("root_id") "root_id", "run_id" FROM "questions"
  WHERE "root_id" IS NOT NULL AND "payload"->>'toolName' = 'checkpoint' AND "status" = 'answered'
    AND (CASE WHEN "answer"->>'kind' = 'permission' THEN "answer"->>'decision' ELSE 'deny' END) = 'deny'
  ORDER BY "root_id", "answered_at" DESC NULLS LAST, "id" DESC
) q WHERE q."root_id" = r."id" AND r."state" = 'stopped';

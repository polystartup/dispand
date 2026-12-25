ALTER TABLE "questions" ADD COLUMN "outcome" text;--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_outcome_check" CHECK ("questions"."outcome" in ('done', 'failed'));
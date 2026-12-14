ALTER TABLE "triggers" DROP CONSTRAINT "triggers_built_in_check";--> statement-breakpoint
DROP INDEX "triggers_one_review_idx";--> statement-breakpoint
ALTER TABLE "triggers" DROP COLUMN "built_in";
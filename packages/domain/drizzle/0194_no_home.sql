-- There is no Home any more: every one goes, with its widgets (by cascade), in every workspace. What they showed stays.
DELETE FROM "pages" WHERE "kind" = 'home';--> statement-breakpoint
ALTER TABLE "pages" DROP CONSTRAINT "pages_kind_check";--> statement-breakpoint
DROP INDEX "pages_one_home_idx";--> statement-breakpoint
ALTER TABLE "pages" DROP COLUMN "kind";

-- A repository opened while it wasn't public narrows its Job's sessions (`git/narrow.ts`): its row is stored before the
-- runner is asked, pending until it says it narrowed, which the gateway waits for; the Job's own record (`job_narrowings`)
-- outlives the tool. A row from before had no visibility read: it is taken as private and pending, its Job narrowed.
CREATE TABLE "job_narrowings" (
	"run_id" text PRIMARY KEY NOT NULL,
	"narrowed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "job_repositories" ADD COLUMN "private" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "job_repositories" ADD COLUMN "pending" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "job_narrowings" ADD CONSTRAINT "job_narrowings_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
UPDATE "job_repositories" SET "private" = true, "pending" = true;--> statement-breakpoint
INSERT INTO "job_narrowings" ("run_id") SELECT DISTINCT "run_id" FROM "job_repositories";--> statement-breakpoint
-- A held workspace's Jobs write none, as every table of a run's (`dispand_held_by_run`).
CREATE TRIGGER dispand_held_insert AFTER INSERT ON "job_narrowings" REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_run();--> statement-breakpoint
CREATE TRIGGER dispand_held_update AFTER UPDATE ON "job_narrowings" REFERENCING OLD TABLE AS former NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_run();--> statement-breakpoint
CREATE TRIGGER dispand_held_delete AFTER DELETE ON "job_narrowings" REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_run();

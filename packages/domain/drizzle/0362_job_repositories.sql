CREATE TABLE "job_repositories" (
	"run_id" text NOT NULL,
	"repository" text NOT NULL,
	"tool_id" text NOT NULL,
	"bytes" bigint DEFAULT 0 NOT NULL,
	"mark" text NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_repositories_run_id_repository_pk" PRIMARY KEY("run_id","repository")
);
--> statement-breakpoint
ALTER TABLE "job_repositories" ADD CONSTRAINT "job_repositories_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_repositories" ADD CONSTRAINT "job_repositories_tool_id_tools_id_fk" FOREIGN KEY ("tool_id") REFERENCES "public"."tools"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "job_repositories_tool_idx" ON "job_repositories" USING btree ("tool_id");--> statement-breakpoint
CREATE TRIGGER dispand_held_insert AFTER INSERT ON "job_repositories" REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_run();--> statement-breakpoint
CREATE TRIGGER dispand_held_update AFTER UPDATE ON "job_repositories" REFERENCING OLD TABLE AS former NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_run();--> statement-breakpoint
CREATE TRIGGER dispand_held_delete AFTER DELETE ON "job_repositories" REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_run();

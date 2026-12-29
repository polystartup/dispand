CREATE TABLE "staged_pushes" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"repository" text NOT NULL,
	"tool_id" text NOT NULL,
	"branch" text NOT NULL,
	"old_sha" text,
	"new_sha" text NOT NULL,
	"base" text,
	"summary" jsonb NOT NULL,
	"bytes" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "staged_pushes" ADD CONSTRAINT "staged_pushes_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staged_pushes" ADD CONSTRAINT "staged_pushes_tool_id_tools_id_fk" FOREIGN KEY ("tool_id") REFERENCES "public"."tools"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "staged_pushes_branch" ON "staged_pushes" USING btree ("run_id","repository","branch");--> statement-breakpoint
CREATE INDEX "staged_pushes_tool_idx" ON "staged_pushes" USING btree ("tool_id");--> statement-breakpoint
CREATE TRIGGER dispand_held_insert AFTER INSERT ON "staged_pushes" REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_run();--> statement-breakpoint
CREATE TRIGGER dispand_held_update AFTER UPDATE ON "staged_pushes" REFERENCING OLD TABLE AS former NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_run();--> statement-breakpoint
CREATE TRIGGER dispand_held_delete AFTER DELETE ON "staged_pushes" REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_run();

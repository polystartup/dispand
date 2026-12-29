CREATE TABLE "published_branches" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"tool_id" text NOT NULL,
	"repository" text NOT NULL,
	"branch" text NOT NULL,
	"agent_id" text,
	"run_id" text,
	"sha" text NOT NULL,
	"pull_request" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "published_branches" ADD CONSTRAINT "published_branches_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "published_branches" ADD CONSTRAINT "published_branches_tool_id_tools_id_fk" FOREIGN KEY ("tool_id") REFERENCES "public"."tools"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "published_branches" ADD CONSTRAINT "published_branches_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "published_branches" ADD CONSTRAINT "published_branches_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "published_branches_branch" ON "published_branches" USING btree ("tool_id","repository","branch");--> statement-breakpoint
CREATE INDEX "published_branches_workspace_idx" ON "published_branches" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "published_branches_agent_idx" ON "published_branches" USING btree ("agent_id");--> statement-breakpoint
CREATE INDEX "published_branches_run_idx" ON "published_branches" USING btree ("run_id");;--> statement-breakpoint
CREATE TRIGGER dispand_held_insert AFTER INSERT ON "published_branches" REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_workspace();--> statement-breakpoint
CREATE TRIGGER dispand_held_update AFTER UPDATE ON "published_branches" REFERENCING OLD TABLE AS former NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_workspace();--> statement-breakpoint
CREATE TRIGGER dispand_held_delete AFTER DELETE ON "published_branches" REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_workspace();
CREATE TABLE "access_grants" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"item_type" text NOT NULL,
	"item_id" text NOT NULL,
	"user_id" text,
	"team_id" text,
	"everyone" boolean DEFAULT false NOT NULL,
	"level" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "access_grants_subject_key" UNIQUE NULLS NOT DISTINCT("item_type","item_id","user_id","team_id","everyone"),
	CONSTRAINT "access_grants_item_type_check" CHECK ("access_grants"."item_type" in ('agent', 'trigger', 'workflow', 'table', 'page', 'skill', 'account', 'runner', 'harness', 'conversation')),
	CONSTRAINT "access_grants_level_check" CHECK ("access_grants"."level" in ('view', 'edit', 'manage')),
	CONSTRAINT "access_grants_one_subject" CHECK (num_nonnulls("access_grants"."user_id", "access_grants"."team_id", nullif("access_grants"."everyone", false)) = 1)
);
--> statement-breakpoint
CREATE TABLE "run_limits" (
	"run_id" text NOT NULL,
	"item_type" text NOT NULL,
	"item_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_limits_run_id_item_type_item_id_pk" PRIMARY KEY("run_id","item_type","item_id"),
	CONSTRAINT "run_limits_item_type_check" CHECK ("run_limits"."item_type" in ('agent', 'trigger', 'workflow', 'table', 'page', 'skill', 'account', 'runner', 'harness', 'conversation'))
);
--> statement-breakpoint
ALTER TABLE "access_grants" ADD CONSTRAINT "access_grants_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_grants" ADD CONSTRAINT "access_grants_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_grants" ADD CONSTRAINT "access_grants_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_limits" ADD CONSTRAINT "run_limits_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "access_grants_item_idx" ON "access_grants" USING btree ("workspace_id","item_type","item_id");--> statement-breakpoint
CREATE INDEX "access_grants_team_idx" ON "access_grants" USING btree ("team_id");--> statement-breakpoint
CREATE TRIGGER dispand_held_insert AFTER INSERT ON "access_grants" REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_workspace();--> statement-breakpoint
CREATE TRIGGER dispand_held_update AFTER UPDATE ON "access_grants" REFERENCING OLD TABLE AS former NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_workspace();--> statement-breakpoint
CREATE TRIGGER dispand_held_delete AFTER DELETE ON "access_grants" REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_workspace();--> statement-breakpoint
CREATE TRIGGER dispand_held_insert AFTER INSERT ON "run_limits" REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_run();--> statement-breakpoint
CREATE TRIGGER dispand_held_update AFTER UPDATE ON "run_limits" REFERENCING OLD TABLE AS former NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_run();--> statement-breakpoint
CREATE TRIGGER dispand_held_delete AFTER DELETE ON "run_limits" REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_run();

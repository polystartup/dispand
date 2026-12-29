CREATE TABLE "team_permissions" (
	"team_id" text NOT NULL,
	"permission" text NOT NULL,
	CONSTRAINT "team_permissions_team_id_permission_pk" PRIMARY KEY("team_id","permission"),
	CONSTRAINT "team_permissions_permission_check" CHECK ("team_permissions"."permission" in ('people', 'teams', 'audit', 'budgets', 'settings', 'tools', 'plugins', 'runners', 'harnesses', 'oversee'))
);
--> statement-breakpoint
ALTER TABLE "teams" ADD COLUMN "builtin" text;--> statement-breakpoint
ALTER TABLE "team_permissions" ADD CONSTRAINT "team_permissions_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "teams_workspace_builtin_idx" ON "teams" USING btree ("workspace_id","builtin");--> statement-breakpoint
ALTER TABLE "teams" ADD CONSTRAINT "teams_builtin_check" CHECK ("teams"."builtin" in ('admins', 'managers', 'members'));--> statement-breakpoint
CREATE TRIGGER dispand_held_insert AFTER INSERT ON "team_permissions" REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_team();--> statement-breakpoint
CREATE TRIGGER dispand_held_update AFTER UPDATE ON "team_permissions" REFERENCING OLD TABLE AS former NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_team();--> statement-breakpoint
CREATE TRIGGER dispand_held_delete AFTER DELETE ON "team_permissions" REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_team();

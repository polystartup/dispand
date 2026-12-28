CREATE TABLE "take_decisions" (
	"trigger_id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"outcome" text NOT NULL,
	"until" timestamp with time zone,
	"places" integer NOT NULL,
	"working" integer NOT NULL,
	"decided_at" timestamp with time zone NOT NULL,
	CONSTRAINT "take_decisions_outcome_check" CHECK ("take_decisions"."outcome" in ('took', 'full', 'queued', 'held', 'cap', 'budget', 'refused', 'empty'))
);
--> statement-breakpoint
ALTER TABLE "take_decisions" ADD CONSTRAINT "take_decisions_trigger_id_triggers_id_fk" FOREIGN KEY ("trigger_id") REFERENCES "public"."triggers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "take_decisions" ADD CONSTRAINT "take_decisions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE TRIGGER dispand_held_insert AFTER INSERT ON "take_decisions" REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_workspace();--> statement-breakpoint
CREATE TRIGGER dispand_held_update AFTER UPDATE ON "take_decisions" REFERENCING OLD TABLE AS former NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_workspace();--> statement-breakpoint
CREATE TRIGGER dispand_held_delete AFTER DELETE ON "take_decisions" REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_workspace();
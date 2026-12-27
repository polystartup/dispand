CREATE TABLE "take_rows" (
	"trigger_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"table_id" text NOT NULL,
	"row_id" text NOT NULL,
	"state" text NOT NULL,
	"version" bigint,
	"waiting_since" timestamp with time zone NOT NULL,
	"event_id" text,
	"run_id" text,
	"taken_at" timestamp with time zone,
	CONSTRAINT "take_rows_trigger_id_row_id_pk" PRIMARY KEY("trigger_id","row_id"),
	CONSTRAINT "take_rows_state_check" CHECK ("take_rows"."state" in ('waiting', 'taken', 'done', 'failed', 'stopped'))
);
--> statement-breakpoint
ALTER TABLE "triggers" ADD COLUMN "takes" boolean GENERATED ALWAYS AS ("config" ? 'take') STORED;--> statement-breakpoint
ALTER TABLE "take_rows" ADD CONSTRAINT "take_rows_trigger_id_triggers_id_fk" FOREIGN KEY ("trigger_id") REFERENCES "public"."triggers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "take_rows" ADD CONSTRAINT "take_rows_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "take_rows" ADD CONSTRAINT "take_rows_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "take_rows" ADD CONSTRAINT "take_rows_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "take_rows_run_idx" ON "take_rows" USING btree ("run_id") WHERE "take_rows"."run_id" is not null;
CREATE TABLE "morning_summaries" (
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"summarized_on" date NOT NULL,
	"summarized_from" timestamp with time zone,
	"summarized_at" timestamp with time zone,
	CONSTRAINT "morning_summaries_workspace_id_user_id_pk" PRIMARY KEY("workspace_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "notification_settings" ADD COLUMN "summary_hour" smallint;--> statement-breakpoint
ALTER TABLE "notification_settings" ADD COLUMN "summary_time_zone" text;--> statement-breakpoint
ALTER TABLE "morning_summaries" ADD CONSTRAINT "morning_summaries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "morning_summaries" ADD CONSTRAINT "morning_summaries_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "morning_summaries_user_idx" ON "morning_summaries" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "notification_settings" ADD CONSTRAINT "notification_settings_summary" CHECK ("notification_settings"."summary_hour" is null or ("notification_settings"."summary_hour" between 5 and 11 and "notification_settings"."summary_time_zone" is not null));
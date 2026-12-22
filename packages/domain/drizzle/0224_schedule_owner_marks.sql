CREATE TABLE "schedule_edits" (
	"trigger_id" text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "others_edited" boolean DEFAULT false NOT NULL;
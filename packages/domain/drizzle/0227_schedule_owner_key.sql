ALTER TABLE "schedule_edits" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "schedule_edits" CASCADE;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "workspace_key" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "triggers" ADD COLUMN "workspace_key" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "triggers" ADD COLUMN "changed_by" text;--> statement-breakpoint
ALTER TABLE "triggers" ADD CONSTRAINT "triggers_changed_by_user_id_fk" FOREIGN KEY ("changed_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedules" DROP COLUMN "others_edited";
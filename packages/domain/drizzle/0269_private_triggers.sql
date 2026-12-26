ALTER TABLE "questions" ADD COLUMN "apart" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "tool_sign_in_agents" ADD COLUMN "removed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "tool_sign_in_agents" ADD COLUMN "declined" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "triggers" ADD COLUMN "access" text DEFAULT 'workspace' NOT NULL;--> statement-breakpoint
ALTER TABLE "triggers" ADD COLUMN "private_opened_by" text;--> statement-breakpoint
ALTER TABLE "triggers" ADD CONSTRAINT "triggers_private_opened_by_user_id_fk" FOREIGN KEY ("private_opened_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "triggers" ADD CONSTRAINT "triggers_access_check" CHECK ("triggers"."access" in ('private', 'workspace'));
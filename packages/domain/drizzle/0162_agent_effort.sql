ALTER TABLE "agents" ADD COLUMN "effort" text;--> statement-breakpoint
ALTER TABLE "cloud_sessions" ADD COLUMN "effort" text;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_effort_check" CHECK ("agents"."effort" in ('low', 'medium', 'high'));--> statement-breakpoint
ALTER TABLE "cloud_sessions" ADD CONSTRAINT "cloud_sessions_effort_check" CHECK ("cloud_sessions"."effort" in ('low', 'medium', 'high'));
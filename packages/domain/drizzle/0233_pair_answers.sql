ALTER TABLE "questions" ADD COLUMN "apart" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "tool_sign_in_agents" ADD COLUMN "removed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "tool_sign_in_agents" ADD COLUMN "declined" boolean DEFAULT false NOT NULL;
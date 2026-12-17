DROP TABLE "agent_skill_tool_permissions" CASCADE;--> statement-breakpoint
ALTER TABLE "agent_tools" DROP COLUMN "unasked";--> statement-breakpoint
ALTER TABLE "agent_tools" DROP COLUMN "denied";--> statement-breakpoint
ALTER TABLE "agent_tools" DROP COLUMN "strict_target";
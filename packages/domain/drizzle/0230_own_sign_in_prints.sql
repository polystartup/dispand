-- An approval kept at a revision says nothing of the rest of the agent: its person is asked again.
DELETE FROM "tool_sign_in_agents";--> statement-breakpoint
ALTER TABLE "tool_sign_in_agents" ADD COLUMN "agent_print" text NOT NULL;--> statement-breakpoint
ALTER TABLE "tool_sign_in_agents" DROP COLUMN "revision";
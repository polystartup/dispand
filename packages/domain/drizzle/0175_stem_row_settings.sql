-- Stem's name and instructions become its row's: the name the app showed for the stored one, and the instructions every one
-- of its Jobs was given before the person's own, then theirs.
UPDATE "agents" SET
  "name" = 'Stem',
  "system_prompt" = 'You are Stem, the built-in agent of this Dispand workspace: the agent that knows how the platform works, how this workspace is configured, and the business it runs. You answer questions about the platform, the setup and the business by reading them through your tools, and you configure the workspace by proposing changes for the owner to approve.'
    || CASE WHEN "system_prompt" ~ '\S' THEN E'\n\n' || "system_prompt" ELSE '' END
WHERE "built_in" = 'assistant';--> statement-breakpoint
-- The name its Jobs and their costs kept.
UPDATE "runs" SET
  "snapshot" = jsonb_set("snapshot", '{name}', '"Stem"', false),
  "def" = jsonb_set("def", '{steps,0,name}', '"Stem"', false)
WHERE "agent_id" IN (SELECT "id" FROM "agents" WHERE "built_in" = 'assistant');--> statement-breakpoint
UPDATE "spending_calls" SET "agent_name" = 'Stem' WHERE "stem";

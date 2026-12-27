-- An agent made from a plugin's template follows it: its instructions and the plugin's skills are the plugin's, its owner adds
-- additional instructions. One whose owner changed either is made theirs, as `agents.unlink` makes it; a private one too, as nothing
-- private follows a plugin. The others follow their template; what else their owner changed stays as their own values.
ALTER TABLE "agents" ADD COLUMN "extra_instructions" text DEFAULT '' NOT NULL;--> statement-breakpoint
UPDATE "agents" SET "plugin_id" = NULL, "plugin_component" = NULL
WHERE "plugin_id" IS NOT NULL AND (
  "access" = 'private'
  OR "overridden" ? 'systemPrompt'
  OR ("overridden" ? 'skillPackageIds' AND EXISTS (
    SELECT 1 FROM jsonb_array_elements_text(coalesce("upstream" -> 'skillPackageIds', '[]'::jsonb)) AS p(id)
    WHERE NOT EXISTS (SELECT 1 FROM "agent_skills" s WHERE s."agent_id" = "agents"."id" AND s."package_id" = p.id)
  ))
);--> statement-breakpoint
-- Agents have no plugin conflicts any more: theirs go, and an update's Approval that waited on nothing else with them.
WITH "gone" AS (DELETE FROM "plugin_conflicts" WHERE "kind" = 'agent' RETURNING "run_id")
UPDATE "questions" SET "status" = 'expired'
WHERE "status" = 'pending' AND "payload" ->> 'toolName' = 'plugin_update'
  AND "run_id" IN (SELECT "run_id" FROM "gone")
  AND NOT EXISTS (SELECT 1 FROM "plugin_conflicts" c WHERE c."run_id" = "questions"."run_id" AND c."status" = 'approval' AND c."kind" <> 'agent');--> statement-breakpoint
ALTER TABLE "plugin_conflicts" DROP CONSTRAINT "plugin_conflicts_kind_check";--> statement-breakpoint
ALTER TABLE "plugin_conflicts" ADD CONSTRAINT "plugin_conflicts_kind_check" CHECK ("plugin_conflicts"."kind" in ('tool', 'trigger', 'table', 'skill_file'));--> statement-breakpoint
ALTER TABLE "agents" DROP COLUMN "upstream";--> statement-breakpoint
ALTER TABLE "agents" DROP COLUMN "overridden";

-- An agent made from a plugin's template follows it: its instructions and the plugin's skills are the plugin's, its owner adds
-- additional instructions. One whose owner changed either is made theirs, as `agents.unlink` makes it; a private one too, as nothing
-- private follows a plugin. The others follow their template; what else their owner changed stays as their own values.
ALTER TABLE "agents" ADD COLUMN "extra_instructions" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_tables" ADD COLUMN "template_name" text;--> statement-breakpoint
-- Their plugin's triggers go with them, as `agents.unlink` takes them; and agents have no plugin conflicts any more. The conflicts of
-- both go, and an update's Approval that waited on nothing else with them.
WITH "unlinked" AS (
  UPDATE "agents" SET "plugin_id" = NULL, "plugin_component" = NULL
  WHERE "plugin_id" IS NOT NULL AND (
    "access" = 'private'
    OR "overridden" ? 'systemPrompt'
    OR ("overridden" ? 'skillPackageIds' AND EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(coalesce("upstream" -> 'skillPackageIds', '[]'::jsonb)) AS p(id)
      WHERE NOT EXISTS (SELECT 1 FROM "agent_skills" s WHERE s."agent_id" = "agents"."id" AND s."package_id" = p.id)
    ))
  )
  RETURNING "id"
), "freed" AS (
  UPDATE "triggers" SET "plugin_id" = NULL, "plugin_component" = NULL, "upstream" = NULL, "overridden" = '[]'::jsonb
  WHERE "plugin_id" IS NOT NULL AND "agent_id" IN (SELECT "id" FROM "unlinked")
  RETURNING "id"
), "gone" AS (
  DELETE FROM "plugin_conflicts" WHERE "kind" = 'agent' OR ("kind" = 'trigger' AND "element_id" IN (SELECT "id" FROM "freed"))
  RETURNING "id", "run_id"
)
UPDATE "questions" SET "status" = 'expired'
WHERE "status" = 'pending' AND "payload" ->> 'toolName' = 'plugin_update'
  AND "run_id" IN (SELECT "run_id" FROM "gone")
  AND NOT EXISTS (
    SELECT 1 FROM "plugin_conflicts" c
    WHERE c."run_id" = "questions"."run_id" AND c."status" = 'approval' AND c."id" NOT IN (SELECT "id" FROM "gone")
  );--> statement-breakpoint
-- The tables a following agent has from its template are those of its plugin's values, kept by id with the template's name for each:
-- the plugin's table by its component, the owner's by its name.
UPDATE "agent_tables" SET "template_name" = CASE WHEN t."plugin_id" = a."plugin_id" THEN coalesce(t."plugin_component", t."name") ELSE t."name" END
FROM "agents" a, "tables" t
WHERE a."id" = "agent_tables"."agent_id" AND t."id" = "agent_tables"."table_id" AND a."plugin_id" IS NOT NULL
  AND jsonb_typeof(a."upstream" -> 'dataTables') = 'array' AND (a."upstream" -> 'dataTables') ? "agent_tables"."table_id";--> statement-breakpoint
-- A table renamed since: when one of them matches none of the names its template last took and one of those names matches none of them, it is that one.
WITH "named" AS (
  SELECT a."id" AS "agent_id", n."name"
  FROM "agents" a
  JOIN "plugins" p ON p."id" = a."plugin_id"
  CROSS JOIN LATERAL (
    SELECT coalesce(
      p."definitions" -> 'pending' -> lower(a."plugin_component"),
      (SELECT d FROM jsonb_array_elements(p."definitions" -> 'agents') d WHERE lower(d ->> 'name') = lower(a."plugin_component") LIMIT 1)
    ) AS "d"
  ) t
  CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(t."d" -> 'tables') = 'array' THEN t."d" -> 'tables' ELSE '[]'::jsonb END) n("name")
), "lone_name" AS (
  SELECT x."agent_id", min(x."name") AS "name" FROM "named" x
  WHERE NOT EXISTS (SELECT 1 FROM "agent_tables" g WHERE g."agent_id" = x."agent_id" AND lower(g."template_name") = lower(x."name"))
  GROUP BY x."agent_id" HAVING count(*) = 1
), "lone_table" AS (
  SELECT g."agent_id", min(g."table_id") AS "table_id" FROM "agent_tables" g
  WHERE g."template_name" IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM "named" x WHERE x."agent_id" = g."agent_id" AND lower(x."name") = lower(g."template_name"))
  GROUP BY g."agent_id" HAVING count(*) = 1
)
UPDATE "agent_tables" SET "template_name" = n."name"
FROM "lone_name" n JOIN "lone_table" l ON l."agent_id" = n."agent_id"
WHERE "agent_tables"."agent_id" = l."agent_id" AND "agent_tables"."table_id" = l."table_id";--> statement-breakpoint
ALTER TABLE "plugin_conflicts" DROP CONSTRAINT "plugin_conflicts_kind_check";--> statement-breakpoint
ALTER TABLE "plugin_conflicts" ADD CONSTRAINT "plugin_conflicts_kind_check" CHECK ("plugin_conflicts"."kind" in ('tool', 'trigger', 'table', 'skill_file'));--> statement-breakpoint
ALTER TABLE "agents" DROP COLUMN "upstream";--> statement-breakpoint
ALTER TABLE "agents" DROP COLUMN "overridden";

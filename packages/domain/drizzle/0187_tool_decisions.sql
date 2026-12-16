CREATE TABLE "agent_tool_decisions" (
	"agent_id" text NOT NULL,
	"tool_id" text NOT NULL,
	"action" text NOT NULL,
	"decision" text NOT NULL,
	"address_revision" integer,
	"strict_target" text,
	CONSTRAINT "agent_tool_decisions_agent_id_tool_id_action_pk" PRIMARY KEY("agent_id","tool_id","action"),
	CONSTRAINT "agent_tool_decisions_decision_check" CHECK ("agent_tool_decisions"."decision" in ('run', 'ask', 'off')),
	CONSTRAINT "agent_tool_decisions_proof_check" CHECK (("agent_tool_decisions"."decision" = 'run') = ("agent_tool_decisions"."address_revision" is not null))
);
--> statement-breakpoint
ALTER TABLE "tools" ADD COLUMN "address_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_tool_decisions" ADD CONSTRAINT "agent_tool_decisions_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tool_decisions" ADD CONSTRAINT "agent_tool_decisions_tool_id_tools_id_fk" FOREIGN KEY ("tool_id") REFERENCES "public"."tools"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_tool_decisions_tool_idx" ON "agent_tool_decisions" USING btree ("tool_id");--> statement-breakpoint
-- Each saved list becomes one decision per action; where two meet, the stricter stays, so nothing that asked or was Off runs.
-- An Off, wherever it was saved and whatever its tool has become since.
INSERT INTO "agent_tool_decisions" ("agent_id", "tool_id", "action", "decision")
SELECT "agent_id", "tool_id", jsonb_array_elements_text("denied"), 'off' FROM "agent_tools"
UNION
SELECT "agent_id", "tool_id", jsonb_array_elements_text("denied"), 'off' FROM "agent_skill_tool_permissions";--> statement-breakpoint
-- A tool the agent chose: its Runs, given for the same thing as before, but for an action its server no longer lists (one turned
-- off for everyone waits, and a tool not listed yet keeps its defaults)…
INSERT INTO "agent_tool_decisions" ("agent_id", "tool_id", "action", "decision", "address_revision", "strict_target")
SELECT a."agent_id", a."tool_id", run."action", 'run', 0, a."strict_target"
FROM "agent_tools" a JOIN "tools" t ON t."id" = a."tool_id", jsonb_array_elements_text(a."unasked") run("action")
WHERE (t."refreshed_at" IS NULL AND length(run."action") <= 200) OR t."disabled" ? run."action" OR t."actions" @> jsonb_build_array(jsonb_build_object('name', run."action"))
ON CONFLICT DO NOTHING;--> statement-breakpoint
-- …and an Ask for each other action listed, as a person may have set it.
INSERT INTO "agent_tool_decisions" ("agent_id", "tool_id", "action", "decision")
SELECT a."agent_id", a."tool_id", listed."action" ->> 'name', 'ask'
FROM "agent_tools" a JOIN "tools" t ON t."id" = a."tool_id", jsonb_array_elements(t."actions") listed("action")
ON CONFLICT DO NOTHING;--> statement-breakpoint
-- A tool only skills bring: a Run that every one of them had for the tool as it is (`toolPermissionTarget`, as the code hashes
-- it). What was reviewed under strict permissions goes on for a tool one skill brings; nobody reviewed several together.
WITH "brings" AS (
  SELECT s."agent_id", p."tool_id", p."package_id", count(*) OVER (PARTITION BY s."agent_id", p."tool_id") AS "skills"
  FROM "agent_skills" s JOIN "skill_package_tools" p ON p."package_id" = s."package_id"
  WHERE NOT EXISTS (SELECT 1 FROM "agent_tools" a WHERE a."agent_id" = s."agent_id" AND a."tool_id" = p."tool_id")
), "runs" AS (
  SELECT b."agent_id", b."tool_id", b."skills", r."strict_target", run."action"
  FROM "brings" b
  JOIN "tools" t ON t."id" = b."tool_id"
  JOIN "agent_skill_tool_permissions" r ON r."agent_id" = b."agent_id" AND r."skill_package_id" = b."package_id" AND r."tool_id" = b."tool_id",
    jsonb_array_elements_text(r."unasked") run("action")
  WHERE (t."disabled" ? run."action" OR t."actions" @> jsonb_build_array(jsonb_build_object('name', run."action")))
    AND r."target" = encode(sha256(convert_to('[' || concat_ws(',', to_json(t."kind"), coalesce(to_json(t."url"), 'null'), coalesce(to_json(t."url_sealed"), 'null'),
      coalesce(to_json(t."transport"), 'null'), coalesce(to_json(t."runner_id"), 'null'), coalesce(to_json(t."runner_tool"), 'null'), t."permission_revision") || ']', 'UTF8')), 'hex')
)
INSERT INTO "agent_tool_decisions" ("agent_id", "tool_id", "action", "decision", "address_revision", "strict_target")
SELECT "agent_id", "tool_id", "action", 'run', 0, CASE WHEN max("skills") = 1 THEN max("strict_target") END
FROM "runs" GROUP BY "agent_id", "tool_id", "action" HAVING count(*) = max("skills")
ON CONFLICT DO NOTHING;--> statement-breakpoint
-- …and an Ask for each other action listed, as above: each one a person left asking with a skill, or that the skills disagree on.
INSERT INTO "agent_tool_decisions" ("agent_id", "tool_id", "action", "decision")
SELECT r."agent_id", r."tool_id", listed."action" ->> 'name', 'ask'
FROM "agent_skill_tool_permissions" r JOIN "tools" t ON t."id" = r."tool_id", jsonb_array_elements(t."actions") listed("action")
ON CONFLICT DO NOTHING;--> statement-breakpoint
-- …and an Ask for each Run of those lists not kept above: an action listed again asks, whatever its tool's defaults.
-- A name longer than any action's (`McpAction`), which could be saved, is dropped: it names nothing, and may not fit the index.
INSERT INTO "agent_tool_decisions" ("agent_id", "tool_id", "action", "decision")
SELECT "agent_id", "tool_id", "action", 'ask'
FROM (SELECT "agent_id", "tool_id", "unasked" FROM "agent_tools" UNION ALL SELECT "agent_id", "tool_id", "unasked" FROM "agent_skill_tool_permissions") lists,
  jsonb_array_elements_text("unasked") run("action")
WHERE length("action") <= 200
ON CONFLICT DO NOTHING;--> statement-breakpoint
-- The old lists stay a release, for a version taken back: with no Run left in them, one given for an address the tool has left since can't come back.
UPDATE "agent_tools" SET "unasked" = '[]' WHERE "unasked" <> '[]';--> statement-breakpoint
UPDATE "agent_skill_tool_permissions" SET "unasked" = '[]' WHERE "unasked" <> '[]';

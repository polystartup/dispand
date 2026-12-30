-- queue_merge used to ask before every call whatever was stored: a Run or a "run when" rule stored for it then changed nothing.
-- It now follows the agent's settings, so what was stored before counts as asking: only a choice made from now on runs it.
UPDATE "agent_tool_decisions" AS d SET "decision" = 'ask', "strict_target" = NULL
FROM "tools" AS t
WHERE t."id" = d."tool_id" AND t."catalog_id" = 'github' AND d."action" = 'queue_merge' AND d."decision" = 'run';
--> statement-breakpoint
UPDATE "agent_tool_decisions" AS d
SET "limits" = CASE
  WHEN jsonb_array_length(coalesce(d."limits" -> 'neverWhen', '[]'::jsonb)) = 0 THEN NULL
  ELSE jsonb_set(d."limits", '{runWhen}', '[]'::jsonb)
END
FROM "tools" AS t
WHERE t."id" = d."tool_id" AND t."catalog_id" = 'github' AND d."action" = 'queue_merge'
  AND jsonb_array_length(coalesce(d."limits" -> 'runWhen', '[]'::jsonb)) > 0;

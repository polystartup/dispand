-- An account disconnected before 0235 left no row, so the next one its person connects would count as their first, which a trigger opened before uses.
-- A use opened by someone with no sign-in on a private tool the trigger uses ends: they open it again.
UPDATE "triggers" t SET "private_opened_by" = NULL, "private_opened_for" = '[]'::jsonb
FROM "agents" a
WHERE a."id" = t."agent_id" AND t."private_opened_by" IS NOT NULL AND EXISTS (
	SELECT 1 FROM "tools" p
	WHERE p."sign_in_mode" = 'private' AND p."workspace_id" = a."workspace_id"
	AND (
		(t."kind" = 'poll' AND p."id" = t."config" ->> 'toolId')
		OR EXISTS (SELECT 1 FROM "agent_tools" x WHERE x."agent_id" = a."id" AND x."tool_id" = p."id")
		OR EXISTS (
			SELECT 1 FROM "agent_skills" s INNER JOIN "skill_package_tools" r ON r."package_id" = s."package_id"
			WHERE s."agent_id" = a."id" AND r."tool_id" = p."id"
		)
	)
	AND NOT EXISTS (
		SELECT 1 FROM "tool_sign_ins" m
		WHERE m."tool_id" = p."id" AND m."user_id" = t."private_opened_by" AND m."oauth_status" <> 'authorize'
	)
);

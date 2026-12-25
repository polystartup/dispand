-- What a trigger was opened for names the tools too: it uses no account, a person's first there included, on one its agent is given later.
-- Those opened already are for the private tools they use now. A chat uses none.
UPDATE "triggers" t SET "private_opened_for" = t."private_opened_for" || (
	SELECT coalesce(jsonb_agg(p."id" ORDER BY p."id"), '[]'::jsonb) FROM "tools" p
	WHERE p."sign_in_mode" = 'private' AND p."workspace_id" = a."workspace_id"
	AND (
		(t."kind" = 'poll' AND p."id" = t."config" ->> 'toolId')
		OR EXISTS (SELECT 1 FROM "agent_tools" x WHERE x."agent_id" = a."id" AND x."tool_id" = p."id")
		OR EXISTS (
			SELECT 1 FROM "agent_skills" s INNER JOIN "skill_package_tools" r ON r."package_id" = s."package_id"
			WHERE s."agent_id" = a."id" AND r."tool_id" = p."id"
		)
	)
)
FROM "agents" a
WHERE a."id" = t."agent_id" AND t."private_opened_by" IS NOT NULL AND t."config" ->> 'placement' IS DISTINCT FROM 'chat';

ALTER TABLE "tool_sign_ins" ALTER COLUMN "oauth_sealed" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "tool_sign_ins" ADD COLUMN "replaces" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "triggers" ADD COLUMN "private_opened_for" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
-- Whether one ended before those there are isn't known: each is used by the triggers that name it only, as those opened already do now.
UPDATE "tool_sign_ins" SET "replaces" = true;--> statement-breakpoint
UPDATE "triggers" SET "private_opened_for" = (
	SELECT coalesce(jsonb_agg(s."id" ORDER BY s."id"), '[]'::jsonb) FROM "tool_sign_ins" s
	INNER JOIN "agents" a ON a."workspace_id" = s."workspace_id"
	WHERE a."id" = "triggers"."agent_id" AND s."user_id" = "triggers"."private_opened_by"
) WHERE "private_opened_by" IS NOT NULL;--> statement-breakpoint
-- What a trigger open to the workspace took so far may be its owner's private account's: it stays theirs to see, and starts no Job.
UPDATE "triggers" SET "opened_at" = now() WHERE "opened_at" IS NULL AND "access" = 'workspace' AND (
	"private_opened_by" IS NOT NULL
	OR ("kind" = 'poll' AND EXISTS (SELECT 1 FROM "tools" t WHERE t."id" = "triggers"."config" ->> 'toolId' AND t."sign_in_mode" = 'private'))
);

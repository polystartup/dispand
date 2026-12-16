-- Stem's budget for each person becomes each Stem's own budget as an agent: the same amount and period, what it already spent
-- in the period under way, its top-up and what it holds now. No amount moves: `spending_calls`, the workspace's months and
-- every other agent's rows are left as they are.
ALTER TABLE "spending" DROP CONSTRAINT "spending_period_key";--> statement-breakpoint
ALTER TABLE "spending" DROP CONSTRAINT "spending_scope_check";--> statement-breakpoint
ALTER TABLE "spending_limits" DROP CONSTRAINT "spending_limits_scope_check";--> statement-breakpoint
-- The workspace's setting, or the $5 a day that held where nobody changed it.
INSERT INTO "spending_limits" ("id", "workspace_id", "kind", "scope", "agent_id", "period", "amount_cents", "set_by")
SELECT 'limit_' || gen_random_uuid(), a."workspace_id", 'budget', 'agent', a."id", coalesce(l."period", 'day'), coalesce(l."amount_cents", 500), l."set_by"
FROM "agents" a
LEFT JOIN "spending_limits" l ON l."workspace_id" = a."workspace_id" AND l."scope" = 'stem' AND l."kind" = 'budget' AND l."amount_cents" IS NOT NULL
WHERE a."built_in" = 'assistant';--> statement-breakpoint
DELETE FROM "spending_limits" WHERE "scope" = 'stem';--> statement-breakpoint
-- What each Stem spent, in place: its reservations and its Inbox items hang on these rows. No Stem had an agent's row.
UPDATE "spending" s SET "scope" = 'agent', "agent_id" = a."id"
FROM "agents" a
WHERE s."scope" = 'stem' AND a."workspace_id" = s."workspace_id" AND a."owner_id" = s."person_id" AND a."built_in" = 'assistant';--> statement-breakpoint
-- A Stem that is gone has no budget left to count toward.
DELETE FROM "spending" WHERE "scope" = 'stem';--> statement-breakpoint
ALTER TABLE "spending" DROP COLUMN "person_id";--> statement-breakpoint
ALTER TABLE "spending" ADD CONSTRAINT "spending_period_key" UNIQUE NULLS NOT DISTINCT("workspace_id","scope","agent_id","trigger_id","run_id","period","period_start");--> statement-breakpoint
ALTER TABLE "spending" ADD CONSTRAINT "spending_scope_check" CHECK ("spending"."scope" in ('workspace', 'agent', 'trigger', 'jobLimit'));--> statement-breakpoint
ALTER TABLE "spending_limits" ADD CONSTRAINT "spending_limits_scope_check" CHECK ("spending_limits"."scope" in ('workspace', 'agent', 'trigger'));--> statement-breakpoint
-- Stem's triggers may have a budget now, and one set today counts the whole period, as any trigger's does: what each spent, from its calls.
INSERT INTO "spending" ("id", "workspace_id", "scope", "trigger_id", "period", "period_start", "period_end", "settled_micros")
SELECT 'spend_' || gen_random_uuid(), s."workspace_id", 'trigger', c."trigger_id", s."period", s."period_start", s."period_end", sum(c."cost_micros")
FROM "spending" s
JOIN "agents" a ON a."id" = s."agent_id" AND a."built_in" = 'assistant'
JOIN "spending_calls" c ON c."workspace_id" = s."workspace_id" AND c."agent_id" = s."agent_id" AND c."at" >= s."period_start" AND c."at" < s."period_end"
WHERE s."scope" = 'agent' AND c."trigger_id" IS NOT NULL AND NOT c."personal"
GROUP BY s."workspace_id", c."trigger_id", s."period", s."period_start", s."period_end"
ON CONFLICT ("workspace_id","scope","agent_id","trigger_id","run_id","period","period_start") DO UPDATE SET "settled_micros" = "spending"."settled_micros" + excluded."settled_micros";--> statement-breakpoint
-- A Stem that is gone is told from a deleted agent by its name alone.
UPDATE "spending_calls" SET "agent_name" = 'Stem' WHERE "stem" AND "agent_name" IS DISTINCT FROM 'Stem';--> statement-breakpoint
ALTER TABLE "spending_calls" DROP COLUMN "person_id";--> statement-breakpoint
ALTER TABLE "spending_calls" DROP COLUMN "stem";--> statement-breakpoint
-- What waits names the same budget by its agent.
UPDATE "step_runs" st SET "pending_action" = jsonb_set(st."pending_action", '{by}', (st."pending_action"->'by') || jsonb_build_object('scope', 'agent', 'id', a."id", 'name', 'Stem'))
FROM "runs" r, "agents" a
WHERE r."id" = st."run_id" AND st."pending_action"->'by'->>'scope' = 'stem'
	AND a."workspace_id" = r."workspace_id" AND a."owner_id" = st."pending_action"->'by'->>'id' AND a."built_in" = 'assistant';--> statement-breakpoint
UPDATE "poll_items" i SET "held_by" = i."held_by" || jsonb_build_object('scope', 'agent', 'id', t."agent_id"), "message" = replace(i."message", 'spending.waitingAt.stem', 'spending.waitingAt.agent')
FROM "triggers" t WHERE t."id" = i."trigger_id" AND i."held_by"->>'scope' = 'stem';--> statement-breakpoint
UPDATE "event_fires" f SET "held_by" = f."held_by" || jsonb_build_object('scope', 'agent', 'id', t."agent_id"), "message" = replace(f."message", 'spending.waitingAt.stem', 'spending.waitingAt.agent')
FROM "triggers" t WHERE t."id" = f."trigger_id" AND f."held_by"->>'scope' = 'stem';--> statement-breakpoint
-- A reached Stem budget's Inbox item is a manager's to top up, so it says the amounts an agent's does. One still waiting moves to them when the Inbox is next read.
UPDATE "questions" q SET "payload" = q."payload" || jsonb_build_object('scope', 'agent', 'agentId', s."agent_id", 'name', 'Stem', 'amounts', jsonb_build_object(
	'limitCents', (q."payload"->>'budgetCents')::bigint + s."top_up_cents", 'estimatedMicros', s."settled_micros" - p."micros", 'subscriptionMicros', p."micros", 'reserveMicros', null))
FROM "spending" s, LATERAL (
	SELECT coalesce(sum(c."cost_micros"), 0)::bigint AS "micros" FROM "spending_calls" c
	WHERE c."workspace_id" = s."workspace_id" AND c."agent_id" = s."agent_id" AND c."plan_login" AND NOT c."personal" AND c."at" >= s."period_start" AND c."at" < s."period_end"
) p
WHERE s."id" = q."spending_id" AND q."kind" = 'notice' AND q."payload"->>'scope' = 'stem';--> statement-breakpoint
-- A proposal to change every Stem's budget reads as one for the proposer's person's. Not applied yet, it is no longer what its approver read: it fails, to be proposed again.
UPDATE "proposals" p SET "items" = (
	SELECT jsonb_agg(CASE WHEN i->>'tool' = 'spending_set_budget' AND i->'input'->'change'->>'scope' = 'stem' THEN
		i || jsonb_build_object(
			'input', (i->'input') || jsonb_build_object('change', jsonb_build_object('scope', 'agent', 'agentId', coalesce(
				(SELECT a."id" FROM "agents" a JOIN "runs" r ON r."workspace_id" = a."workspace_id" WHERE r."id" = p."run_id" AND a."owner_id" = p."owner_id" AND a."built_in" = 'assistant'),
				p."agent_id"), 'budget', (i->'input'->'change') - 'scope')),
			'shown', coalesce(i->'shown', '{}') || '{"name": "Stem"}')
		|| CASE WHEN i ? 'usedAt' OR p."status" = 'declined' THEN '{}'
			ELSE jsonb_build_object('usedAt', to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'failed', true) END
		ELSE i END ORDER BY n)
	FROM jsonb_array_elements(p."items") WITH ORDINALITY AS e(i, n))
WHERE p."items" @> '[{"tool": "spending_set_budget", "input": {"change": {"scope": "stem"}}}]';--> statement-breakpoint
-- The `stem` Audit actor kept its rows from naming anyone: they still name no one.
UPDATE "audit" SET "actor" = CASE WHEN "actor"->>'type' = 'stem' THEN '{"type": "scheduler"}'::jsonb ELSE "actor" END,
	"details" = ("details" - 'via') || CASE WHEN "details"->>'scope' = 'stem' THEN '{"scope": "agent"}'::jsonb ELSE '{}'::jsonb END
WHERE "actor"->>'type' = 'stem' OR "details"->>'scope' = 'stem' OR "details"->>'via' IS NOT NULL;

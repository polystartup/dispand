-- One Stem per workspace: the organization owner's stays, else the oldest, and the others go. What each person did with their
-- own stays theirs, read by nobody else. A Job made meanwhile would be missed here and read by the workspace, so none is.
LOCK TABLE "agents", "triggers", "runs" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
CREATE TABLE "merging_stems" AS
SELECT a."id", a."workspace_id", a."owner_id", first_value(a."id") OVER (PARTITION BY a."workspace_id" ORDER BY
  EXISTS (SELECT 1 FROM "organization_members" m WHERE m."organization_id" = w."organization_id" AND m."user_id" = a."owner_id" AND m."role" = 'owner') DESC,
  a."created_at", a."id") AS "kept_id"
FROM "agents" a JOIN "workspaces" w ON w."id" = a."workspace_id"
WHERE a."built_in" = 'assistant';--> statement-breakpoint
-- What stops, as a person's stop does: the going runs of a Stem that goes, its chats included, the going workflow runs that
-- name one, the Jobs of the Stem that stays (they began as one person's and would go on half the workspace's), and what any of
-- them is waiting for another agent to answer.
CREATE TABLE "merging_stopped" AS
WITH RECURSIVE "stopped" ("id") AS (
  SELECT r."id" FROM "runs" r JOIN "merging_stems" s ON s."id" = r."agent_id"
  WHERE r."status" IN ('running', 'waiting') AND (s."id" <> s."kept_id" OR r."conversation_id" IS NULL)
  UNION
  SELECT r."id" FROM "runs" r LEFT JOIN "workflow_versions" v ON v."workflow_id" = r."workflow_id" AND v."version" = r."version"
  WHERE r."status" IN ('running', 'waiting') AND r."source" = 'workflow' AND EXISTS (
    SELECT 1 FROM "merging_stems" s WHERE s."id" <> s."kept_id" AND s."workspace_id" = r."workspace_id"
      AND jsonb_path_exists(coalesce(r."def", v."def"), '$.**.agentId ? (@ == $id)', jsonb_build_object('id', s."id")))
  UNION
  SELECT c."id" FROM "stopped" p
  JOIN "questions" q ON q."run_id" = p."id" AND q."kind" = 'consult' AND q."status" = 'pending'
  JOIN "runs" c ON c."id" = q."consult_run_id" AND c."status" IN ('running', 'waiting')
)
SELECT "id" FROM "stopped";--> statement-breakpoint
-- What was streaming stays in its message.
WITH "gone" AS (
  DELETE FROM "message_parts" p USING "messages" m
  WHERE m."id" = p."message_id" AND m."run_id" IN (SELECT "id" FROM "merging_stopped")
  RETURNING p."message_id", p."id", p."text"
), "folded" AS (SELECT "message_id", string_agg("text", '' ORDER BY "id") AS "text" FROM "gone" GROUP BY "message_id")
UPDATE "messages" m SET "text" = m."text" || f."text" FROM "folded" f WHERE f."message_id" = m."id";--> statement-breakpoint
DELETE FROM "personal_grants" WHERE "step_run_id" IN (
  SELECT st."id" FROM "step_runs" st JOIN "merging_stopped" p ON p."id" = st."run_id");--> statement-breakpoint
UPDATE "step_runs" SET "status" = 'failed', "error" = '{"key":"engine.fail.stopped"}', "finished_at" = now(),
  "turn_id" = NULL, "interruptible" = false, "interrupt_after_position" = NULL, "codex_input_id" = NULL, "turn_status" = 'idle',
  "working" = false, "queued_at" = NULL, "queue_class" = NULL, "pending_action" = "pending_action" - 'paused' - 'need' - 'call' - 'by'
WHERE "run_id" IN (SELECT "id" FROM "merging_stopped") AND "status" IN ('pending', 'running', 'waiting');--> statement-breakpoint
WITH "ended" AS (
  UPDATE "runs" SET "status" = 'failed', "error" = '{"key":"engine.fail.stopped"}', "finished_at" = now()
  WHERE "id" IN (SELECT "id" FROM "merging_stopped")
  RETURNING "id", "workspace_id", "owner_id", "agent_id", "source"
)
INSERT INTO "audit" ("id", "workspace_id", "owner_id", "actor", "actor_agent_id", "job_id", "action", "resource_type", "resource_id", "result", "details")
SELECT 'aud_' || gen_random_uuid(), "workspace_id", "owner_id", jsonb_build_object('type', 'job', 'runId', "id"), "agent_id", "id", 'job.failed', 'job', "id",
  'failed', '{"reason": "stopped"}'
FROM "ended" WHERE "source" = 'agent';--> statement-breakpoint
-- A checkpoint's Approval (`root_id`) is its root's: it stays.
WITH "expired" AS (
  UPDATE "questions" SET "status" = 'expired'
  WHERE "run_id" IN (SELECT "id" FROM "merging_stopped") AND "status" = 'pending' AND "root_id" IS NULL
  RETURNING "id", "owner_id", "run_id", "kind", "payload", "consult_run_id"
), "withdrawn" AS (
  UPDATE "proposals" p SET "status" = 'draft', "question_id" = NULL FROM "expired" q WHERE p."question_id" = q."id" AND p."status" = 'asked'
), "consults" AS (
  INSERT INTO "audit" ("id", "workspace_id", "owner_id", "actor", "actor_agent_id", "job_id", "action", "resource_type", "resource_id", "result", "details")
  SELECT 'aud_' || gen_random_uuid(), r."workspace_id", q."owner_id", jsonb_build_object('type', 'job', 'runId', r."id"), r."agent_id", r."id", 'consult.ended',
    'consult', q."id", 'failed', jsonb_strip_nulls(jsonb_build_object('agentId', a."id", 'consultedJobId', q."consult_run_id", 'outcome', 'stopped'))
  FROM "expired" q JOIN "runs" r ON r."id" = q."run_id" LEFT JOIN "agents" a ON a."id" = q."payload" ->> 'agentId' AND a."workspace_id" = r."workspace_id"
  WHERE q."kind" = 'consult'
)
INSERT INTO "audit" ("id", "workspace_id", "owner_id", "actor", "actor_agent_id", "job_id", "action", "resource_type", "resource_id", "result", "details")
SELECT 'aud_' || gen_random_uuid(), r."workspace_id", q."owner_id", jsonb_build_object('type', 'job', 'runId', r."id"), r."agent_id", r."id", 'question.expired',
  'question', q."id", 'ok', jsonb_build_object('questionKind', q."kind")
FROM "expired" q JOIN "runs" r ON r."id" = q."run_id" WHERE r."source" = 'agent' AND q."kind" <> 'consult';--> statement-breakpoint
-- The plugin fields a stopped Job had to decide are for a person again. A table's changes are offered by the next update.
DELETE FROM "plugin_conflicts" WHERE "kind" = 'table' AND "run_id" IN (SELECT "id" FROM "merging_stopped");--> statement-breakpoint
UPDATE "plugin_conflicts" SET "status" = 'open', "merged" = NULL
WHERE "status" IN ('stem', 'approval') AND "run_id" IN (SELECT "id" FROM "merging_stopped");--> statement-breakpoint
-- Each Stem's past Jobs were read by its person alone: each becomes a private conversation of theirs, which may hold their
-- memory, and which no other agent is told of any more. That Stem's chats may quote them, or one retention
-- has deleted since, and kept no read of them.
WITH "pointed" AS (
  UPDATE "runs" r SET "conversation_id" = r."id" FROM "merging_stems" s WHERE s."id" = r."agent_id" AND r."conversation_id" IS NULL
  RETURNING r."id"
), "told" AS (
  UPDATE "events" e SET "processed_at" = now() FROM "pointed" p WHERE e."table_id" = 'job' AND e."row_id" = p."id" AND e."processed_at" IS NULL
), "unfired" AS (
  DELETE FROM "event_fires" f USING "events" e, "pointed" p
  WHERE f."status" = 'deferred' AND e."id" = f."event_id" AND e."table_id" = 'job' AND e."row_id" = p."id"
)
INSERT INTO "conversation_reads" ("conversation_id", "source")
SELECT p."id", r."source" FROM "pointed" p CROSS JOIN (VALUES ('before'), ('memory')) r ("source")
UNION ALL
SELECT r."id", 'before' FROM "runs" r JOIN "merging_stems" s ON s."id" = r."agent_id" WHERE r."conversation_id" = r."id"
ON CONFLICT DO NOTHING;--> statement-breakpoint
-- One of a deleted person's goes, as their private conversations did with them.
DELETE FROM "runs" r USING "merging_stems" s
WHERE s."id" = r."agent_id" AND r."conversation_id" = r."id" AND r."owner_id" IS NULL AND r."shared_at" IS NULL;--> statement-breakpoint
-- Their chats had that Stem's own memory in their prompt, which is their private memory from here on.
INSERT INTO "conversation_reads" ("conversation_id", "source")
SELECT r."id", 'memory' FROM "runs" r JOIN "merging_stems" s ON s."id" = r."agent_id"
WHERE r."conversation_id" = r."id" AND EXISTS (SELECT 1 FROM "memories" m WHERE m."agent_id" = s."id" AND m."scope" = 'agent')
ON CONFLICT DO NOTHING;--> statement-breakpoint
-- Each Stem's own memory becomes its person's private memory with the Stem that stays, whose own starts empty. Of two entries
-- at one path, the person's private one keeps it, and the other gets the next free one beside it, its history too.
DELETE FROM "memories" m USING "merging_stems" s WHERE s."id" = m."agent_id" AND m."scope" = 'agent' AND s."owner_id" IS NULL;--> statement-breakpoint
DO $$
DECLARE
  entry record;
  n integer;
  free text;
BEGIN
  FOR entry IN
    SELECT * FROM (
      SELECT m."id", m."path", s."kept_id", coalesce(m."person_id", s."owner_id") AS "person_id",
        row_number() OVER (PARTITION BY s."kept_id", coalesce(m."person_id", s."owner_id"), m."path" ORDER BY m."scope" = 'agent', m."updated_at", m."id") AS "nth"
      FROM "memories" m JOIN "merging_stems" s ON s."id" = m."agent_id"
    ) e WHERE e."nth" > 1 ORDER BY e."id"
  LOOP
    n := 2;
    LOOP
      -- At most 120 UTF-16 code units, as `isMemoryPath` counts them: two for a character past U+FFFF.
      free := left(left(entry."path", -3), 116 - length(n::text) - regexp_count(entry."path", '[\U00010000-\U0010FFFF]')) || '-' || n || '.md';
      EXIT WHEN NOT EXISTS (
        SELECT 1 FROM "memories" m JOIN "merging_stems" s ON s."id" = m."agent_id"
        WHERE s."kept_id" = entry."kept_id" AND coalesce(m."person_id", s."owner_id") = entry."person_id" AND m."path" = free);
      n := n + 1;
    END LOOP;
    UPDATE "memories" SET "path" = free WHERE "id" = entry."id";
    UPDATE "memory_revisions" SET "path" = free WHERE "memory_id" = entry."id" AND "path" = entry."path";
  END LOOP;
END $$;--> statement-breakpoint
UPDATE "audit" a SET "details" = jsonb_set(a."details", '{scope}', '"person"')
FROM "memories" m JOIN "merging_stems" s ON s."id" = m."agent_id"
WHERE a."workspace_id" = s."workspace_id" AND a."action" = 'memory.written' AND a."resource_id" = m."id" AND m."scope" = 'agent';--> statement-breakpoint
UPDATE "memories" m SET "scope" = 'person', "person_id" = coalesce(m."person_id", s."owner_id"), "agent_id" = s."kept_id"
FROM "merging_stems" s WHERE s."id" = m."agent_id";--> statement-breakpoint
-- The chat a Stem that goes was made with, never changed, gives its widgets to the chat of the Stem that stays.
CREATE TABLE "merging_chats" AS
SELECT t."id", s."kept_id" FROM "triggers" t JOIN "merging_stems" s ON s."id" = t."agent_id"
WHERE s."id" <> s."kept_id" AND t."kind" = 'manual' AND t."name" = 'Chat' AND t."instructions" = '' AND t."enabled"
  AND t."config" = '{"kind": "manual", "placement": "chat"}' AND t."concurrency" = 'parallel' AND t."rate_cap" = 60
  AND t."plugin_id" IS NULL AND t."updated_at" = t."created_at"
  AND NOT EXISTS (SELECT 1 FROM "spending_limits" l WHERE l."trigger_id" = t."id");--> statement-breakpoint
INSERT INTO "triggers" ("id", "owner_id", "agent_id", "kind", "name", "config")
SELECT DISTINCT ON (s."id") 'trigger_' || gen_random_uuid(), s."owner_id", s."id", 'manual', 'Chat', '{"kind": "manual", "placement": "chat"}'::jsonb
FROM "merging_stems" s JOIN "merging_chats" c ON c."kept_id" = s."id" JOIN "widgets" w ON w."trigger_id" = c."id"
WHERE NOT EXISTS (
  SELECT 1 FROM "triggers" t WHERE t."agent_id" = s."id" AND t."kind" = 'manual' AND t."enabled" AND t."config" ->> 'placement' = 'chat');--> statement-breakpoint
UPDATE "widgets" w SET "trigger_id" = (
  SELECT t."id" FROM "triggers" t WHERE t."agent_id" = c."kept_id" AND t."kind" = 'manual' AND t."enabled" AND t."config" ->> 'placement' = 'chat'
  ORDER BY t."created_at", t."id" LIMIT 1)
FROM "merging_chats" c WHERE c."id" = w."trigger_id";--> statement-breakpoint
DELETE FROM "triggers" t USING "merging_chats" c WHERE c."id" = t."id";--> statement-breakpoint
-- Its review goes too when nobody ever turned it on. Every other trigger moves with its creator, off until someone turns it on.
DELETE FROM "triggers" t USING "merging_stems" s
WHERE s."id" = t."agent_id" AND s."id" <> s."kept_id" AND t."kind" = 'schedule' AND t."name" = 'Review the workspace' AND NOT t."enabled"
  AND t."updated_at" = t."created_at" AND NOT EXISTS (SELECT 1 FROM "trigger_fires" f WHERE f."trigger_id" = t."id")
  AND NOT EXISTS (SELECT 1 FROM "spending_limits" l WHERE l."trigger_id" = t."id");--> statement-breakpoint
-- What a Stem's poll found was read by its person alone: what still waits starts no Job of the workspace's, and the polls kept go.
UPDATE "poll_items" i SET "status" = 'refused', "message" = '{"key":"engine.fire.changed"}', "held_by" = NULL
FROM "triggers" t JOIN "merging_stems" s ON s."id" = t."agent_id" WHERE t."id" = i."trigger_id" AND i."status" = 'deferred';--> statement-breakpoint
DELETE FROM "polls" p USING "triggers" t, "merging_stems" s WHERE t."id" = p."trigger_id" AND s."id" = t."agent_id";--> statement-breakpoint
UPDATE "event_fires" f SET "held_by" = jsonb_set(f."held_by", '{id}', to_jsonb(s."kept_id"))
FROM "merging_stems" s WHERE f."status" = 'deferred' AND f."held_by" ->> 'scope' = 'agent' AND f."held_by" ->> 'id' = s."id";--> statement-breakpoint
UPDATE "triggers" t SET "agent_id" = s."kept_id", "enabled" = false FROM "merging_stems" s WHERE s."id" = t."agent_id" AND s."id" <> s."kept_id";--> statement-breakpoint
-- Money: every Stem's calls, one gone with its person's too, are the one Stem's (no agent's in a workspace that has none).
-- They keep no trigger, as no one but its person read which one spent. A deleted trigger's budget, which still holds its Jobs, keeps no name of it either.
UPDATE "spending_limits" l SET "name" = 'Stem' WHERE l."scope" = 'trigger' AND l."ends_at" IS NOT NULL AND EXISTS (
  SELECT 1 FROM "runs" r JOIN "merging_stems" s ON s."id" = r."agent_id" WHERE r."workspace_id" = l."workspace_id" AND r."job_trigger_id" = l."trigger_id");--> statement-breakpoint
UPDATE "spending_calls" c SET "agent_name" = 'Stem', "trigger_id" = NULL, "trigger_name" = NULL,
  "agent_id" = (SELECT s."id" FROM "merging_stems" s WHERE s."id" = s."kept_id" AND s."workspace_id" = c."workspace_id")
WHERE c."agent_id" IN (SELECT s."id" FROM "merging_stems" s)
  OR (c."agent_name" = 'Stem' AND NOT EXISTS (SELECT 1 FROM "agents" a WHERE a."id" = c."agent_id"));--> statement-breakpoint
-- What each spent in the periods under way counts in the budget that stays, whose amount and top-ups are its own alone.
INSERT INTO "spending" ("id", "workspace_id", "scope", "agent_id", "period", "period_start", "period_end", "settled_micros")
SELECT 'spend_' || gen_random_uuid(), p."workspace_id", 'agent', s."kept_id", p."period", p."period_start", max(p."period_end"), sum(p."settled_micros")
FROM "spending" p JOIN "merging_stems" s ON s."id" = p."agent_id"
WHERE p."scope" = 'agent' AND s."id" <> s."kept_id" AND p."period_end" > now()
GROUP BY p."workspace_id", s."kept_id", p."period", p."period_start"
ON CONFLICT ("workspace_id","scope","agent_id","trigger_id","run_id","period","period_start") DO UPDATE SET "settled_micros" = "spending"."settled_micros" + excluded."settled_micros";--> statement-breakpoint
-- A command one person always allowed in their own chats isn't allowed for everyone, nor shown to them.
UPDATE "agents" SET "cli_rules" = '[]' WHERE "built_in" = 'assistant';--> statement-breakpoint
-- The key would empty `agent_id` too, writing each run twice.
UPDATE "runs" r SET "agent_name" = a."name", "agent_id" = NULL FROM "agents" a JOIN "merging_stems" s ON s."id" = a."id"
WHERE a."id" = r."agent_id" AND s."id" <> s."kept_id";--> statement-breakpoint
DELETE FROM "agents" a USING "merging_stems" s WHERE s."id" = a."id" AND s."id" <> s."kept_id";--> statement-breakpoint
DROP TABLE "merging_chats";--> statement-breakpoint
DROP TABLE "merging_stopped";--> statement-breakpoint
DROP TABLE "merging_stems";--> statement-breakpoint
DROP INDEX "agents_one_assistant_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "agents_one_assistant_idx" ON "agents" USING btree ("workspace_id") WHERE "agents"."built_in" = 'assistant';--> statement-breakpoint
-- A deleted person's conversations that aren't shared go, and the key takes what they consulted. Stem is the workspace's and
-- stays. The names are schema-qualified: it also fires inside the purge, whose search_path is pinned.
CREATE OR REPLACE FUNCTION dispand_person_deleted() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM public.runs WHERE owner_id = OLD.id AND conversation_id = id AND shared_at IS NULL;
  RETURN OLD;
END $$;--> statement-breakpoint
ALTER TABLE "audit" DROP CONSTRAINT "audit_action_check";--> statement-breakpoint
ALTER TABLE "audit" ADD CONSTRAINT "audit_action_check" CHECK ("audit"."action" in ('job.created', 'job.queued', 'job.started', 'job.grantIssued', 'job.paused', 'job.turn', 'job.turnInterrupt', 'job.reopened', 'job.chatSelection', 'job.woken', 'job.steered', 'job.waiting', 'job.finished', 'job.failed', 'job.skipped', 'job.failureAcknowledged', 'checkpoint.reached', 'checkpoint.answered', 'question.asked', 'question.answered', 'question.awaitingConsent', 'question.consented', 'question.expired', 'question.refused', 'question.rerouted', 'question.unanswered', 'consult.asked', 'consult.ended', 'conversation.shared', 'conversation.unshared', 'platform.call', 'tool.call', 'tool.moved', 'poll.run', 'poll.itemRetried', 'event.recorded', 'memory.written', 'agent.updated', 'agent.deleted', 'harness.updated', 'skill.updated', 'tool.updated', 'tool.signedIn', 'trigger.created', 'trigger.updated', 'trigger.deleted', 'plugin.decided', 'plugin.nativeGranted', 'plugin.nativeApproved', 'plugin.nativeWanted', 'plugin.nativeDeclined', 'plugin.nativeDeclineCleared', 'workspace.created', 'workspace.renamed', 'workspace.runnerRegistered', 'workspace.runnerRevoked', 'workspace.harnessMoved', 'workspace.subscriptionEnrolled', 'workspace.subscriptionEnded', 'workspace.memberRemoved', 'workspace.memberAssigned', 'workspace.organizationMemberRemoved', 'workspace.ownershipTransferred', 'workspace.personArchived', 'workspace.personPurged', 'workspace.personRestored', 'workspace.retentionChanged', 'workspace.strictPermissionsSwitched', 'workspace.contentRemoved', 'workspace.invited', 'workspace.invitationRevoked', 'workspace.invitationAccepted', 'profile.updated', 'budget.set', 'budget.warned', 'budget.reached', 'budget.answered', 'budget.stopped', 'budget.resumed', 'budget.jobLimitReached', 'budget.jobLimitAnswered'));

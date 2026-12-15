-- Every conversation is its person's: a run points to its conversation, whose own row says who reads it.
ALTER TABLE "runs" ADD COLUMN "conversation_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "shared_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_conversation_id_runs_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "runs_conversation_idx" ON "runs" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "runs_shared_idx" ON "runs" USING btree ("workspace_id") WHERE "runs"."shared_at" is not null;--> statement-breakpoint
CREATE INDEX "runs_workspace_idx" ON "runs" USING btree ("workspace_id","created_at","id");--> statement-breakpoint
-- A chat is its own conversation: a Job whose trigger is a chat, and a workflow run whose version's trigger is one.
UPDATE "runs" SET "conversation_id" = "id"
WHERE ("source" = 'agent' AND "def" #>> '{trigger,field,type}' = 'chat')
  OR ("source" = 'workflow' AND EXISTS (
    SELECT 1 FROM "workflow_versions" v
    WHERE v."workflow_id" = "runs"."workflow_id" AND v."version" = "runs"."version" AND v."def" #>> '{trigger,field,type}' = 'chat'));--> statement-breakpoint
-- A consulted run follows its asker up the whole chain of consults: into the asker's conversation, or none when the
-- first asker is in none. One whose asker is gone becomes a conversation of its own, and what it consulted follows it.
WITH RECURSIVE "chain" ("id", "conversation_id") AS (
  SELECT r."id", a."conversation_id"
  FROM "runs" r JOIN "runs" a ON a."id" = r."cause" ->> 'jobId'
  WHERE r."trigger" ->> 'type' = 'consult' AND a."trigger" ->> 'type' IS DISTINCT FROM 'consult'
  UNION ALL
  SELECT r."id", r."id"
  FROM "runs" r
  WHERE r."trigger" ->> 'type' = 'consult' AND NOT EXISTS (SELECT 1 FROM "runs" a WHERE a."id" = r."cause" ->> 'jobId')
  UNION ALL
  SELECT r."id", c."conversation_id"
  FROM "runs" r JOIN "chain" c ON r."cause" ->> 'jobId' = c."id"
  WHERE r."trigger" ->> 'type' = 'consult'
)
UPDATE "runs" SET "conversation_id" = "chain"."conversation_id"
FROM "chain" WHERE "runs"."id" = "chain"."id" AND "chain"."conversation_id" IS NOT NULL;--> statement-breakpoint
-- A conversation's Job events start nothing more: a trigger on Jobs would pass on what nobody else reads from now on.
-- What they already started stays, and counts in its trigger's hourly cap.
UPDATE "events" e SET "processed_at" = now() FROM "runs" r
WHERE e."table_id" = 'job' AND e."processed_at" IS NULL AND r."id" = e."row_id" AND r."conversation_id" IS NOT NULL;--> statement-breakpoint
DELETE FROM "event_fires" f USING "events" e, "runs" r
WHERE f."status" = 'deferred' AND e."id" = f."event_id" AND e."table_id" = 'job' AND r."id" = e."row_id" AND r."conversation_id" IS NOT NULL;--> statement-breakpoint
-- A conversation whose person was deleted is erased, going or not, with what it consulted (the key), as
-- `dispand_person_deleted()` does below from now on: nobody reads it, and its questions could go to no one.
DELETE FROM "runs" r WHERE r."conversation_id" = r."id" AND r."owner_id" IS NULL;--> statement-breakpoint
-- A conversation's question waiting for someone else goes back to its person, with a new 72 hours when it is routed.
-- A checkpoint's Approval (`root_id`), a consult (asked of an agent) and a spending notice stay where they are.
UPDATE "questions" q
SET "owner_id" = c."owner_id",
  "addressee_id" = c."owner_id",
  "route" = CASE WHEN q."route" IS NULL THEN NULL
    ELSE jsonb_build_object('hop', 0, 'reason', 'starter', 'tried', jsonb_build_array(c."owner_id")) END,
  "answer_by" = CASE WHEN q."route" IS NULL THEN q."answer_by" ELSE now() + interval '72 hours' END
FROM "runs" r JOIN "runs" c ON c."id" = r."conversation_id"
WHERE r."id" = q."run_id" AND q."status" = 'pending' AND q."root_id" IS NULL AND q."kind" IN ('question', 'approval')
  AND q."addressee_id" IS DISTINCT FROM c."owner_id";--> statement-breakpoint
-- A deleted person's conversations that aren't shared go with them, and the key takes what they consulted. Their
-- Stem and its runs still go too. The names are schema-qualified: it also fires inside the purge, whose search_path is pinned.
CREATE OR REPLACE FUNCTION dispand_person_deleted() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM public.runs WHERE owner_id = OLD.id AND conversation_id = id AND shared_at IS NULL;
  DELETE FROM public.runs WHERE agent_id IN (SELECT id FROM public.agents WHERE owner_id = OLD.id AND built_in = 'assistant');
  DELETE FROM public.agents WHERE owner_id = OLD.id AND built_in = 'assistant';
  RETURN OLD;
END $$;--> statement-breakpoint
-- Last, so that it validates the rows just written: a chat without a pointer would be read as the workspace's.
ALTER TABLE "runs" ADD CONSTRAINT "runs_chat_conversation_check" CHECK ("runs"."source" <> 'agent' or "runs"."def" #>> '{trigger,field,type}' is distinct from 'chat' or "runs"."conversation_id" is not null);

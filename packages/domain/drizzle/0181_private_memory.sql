-- The `person` scope: a person's private memory with an agent, which only their private conversations with it read.
ALTER TABLE "memories" DROP CONSTRAINT "memories_scope_check";--> statement-breakpoint
DROP INDEX "memories_scope_path_idx";--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "person_id" text;--> statement-breakpoint
-- Each Stem's own memory, which only its person read, becomes their private memory with it: the same entries, removed ones
-- too, so their history (`memory_revisions`) follows. A Stem of no one keeps its own.
UPDATE "memories" m SET "scope" = 'person', "person_id" = a."owner_id"
FROM "agents" a
WHERE a."id" = m."agent_id" AND m."scope" = 'agent' AND a."built_in" = 'assistant' AND a."owner_id" IS NOT NULL;--> statement-breakpoint
-- Their Audit rows show in their person's list alone, as a new one does.
UPDATE "audit" SET "details" = jsonb_set("details", '{scope}', '"person"')
FROM "memories" m
WHERE "audit"."action" = 'memory.written' AND "audit"."resource_id" = m."id" AND m."scope" = 'person';--> statement-breakpoint
-- Each chat with that Stem had it in its prompt: it says so if it is ever shared.
INSERT INTO "conversation_reads" ("conversation_id", "source")
SELECT r."id", 'memory' FROM "runs" r
WHERE r."conversation_id" = r."id" AND EXISTS (
  SELECT 1 FROM "memories" m WHERE m."agent_id" = r."agent_id" AND m."person_id" = r."owner_id" AND m."scope" = 'person'
)
ON CONFLICT DO NOTHING;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_person_id_user_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "memories_person_idx" ON "memories" USING btree ("person_id");--> statement-breakpoint
CREATE UNIQUE INDEX "memories_scope_path_idx" ON "memories" USING btree ("workspace_id","scope",coalesce("table_id", "agent_id", ''),coalesce("person_id", ''),"path");--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_scope_check" CHECK (("memories"."scope" = 'workspace' and "memories"."table_id" is null and "memories"."agent_id" is null and "memories"."person_id" is null) or ("memories"."scope" = 'table' and "memories"."table_id" is not null and "memories"."agent_id" is null and "memories"."person_id" is null) or ("memories"."scope" = 'agent' and "memories"."agent_id" is not null and "memories"."table_id" is null and "memories"."person_id" is null) or ("memories"."scope" = 'person' and "memories"."person_id" is not null and "memories"."agent_id" is not null and "memories"."table_id" is null));

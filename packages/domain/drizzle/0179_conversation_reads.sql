-- What a private conversation read of its person's others with the same agent, kept from now on.
CREATE TABLE "conversation_reads" (
	"conversation_id" text NOT NULL,
	"source" text NOT NULL,
	CONSTRAINT "conversation_reads_conversation_id_source_pk" PRIMARY KEY("conversation_id","source")
);
--> statement-breakpoint
ALTER TABLE "conversation_reads" ADD CONSTRAINT "conversation_reads_conversation_id_runs_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- What a conversation read until now wasn't kept, so each one says so. A workflow's chat has no agent of its own and reads no run.
INSERT INTO "conversation_reads" ("conversation_id", "source")
SELECT "id", 'before' FROM "runs" WHERE "conversation_id" = "id" AND "source" = 'agent';

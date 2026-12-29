ALTER TABLE "events" ADD COLUMN "actor_agent_id" text;--> statement-breakpoint
-- The agent whose Job wrote a change, from its run as the change is recorded (the run is there: the Job writes it), kept
-- when retention deletes the run. A workflow's run and a person's write have none. One given (an import's, whose run may
-- be gone) stays.
CREATE FUNCTION dispand_events_actor_agent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- `actor_run_id` is generated after BEFORE triggers run: read from `actor`, as it is.
  IF NEW."actor_agent_id" IS NULL AND NEW."actor"->>'runId' IS NOT NULL THEN
    NEW."actor_agent_id" := (SELECT r."agent_id" FROM "runs" r WHERE r."id" = NEW."actor"->>'runId' AND r."source" = 'agent');
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER events_actor_agent BEFORE INSERT ON "events" FOR EACH ROW EXECUTE FUNCTION dispand_events_actor_agent();--> statement-breakpoint
-- The changes already recorded, from their runs still there.
UPDATE "events" e SET "actor_agent_id" = r."agent_id" FROM "runs" r WHERE r."id" = e."actor_run_id" AND r."source" = 'agent';

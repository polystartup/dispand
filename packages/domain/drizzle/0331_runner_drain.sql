ALTER TABLE "runners" ADD COLUMN "drain" jsonb;--> statement-breakpoint
-- A runner's own report of itself (what it can run, its version, when it was last seen, its disk, its drain) is no part
-- of what a hold keeps as it is: a held workspace's runner still says it, and the card shows it. Any other change of
-- its row, or of which workspace it is in, is refused there as on every table.
CREATE FUNCTION dispand_held_runner() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM public.dispand_refuse_held(ARRAY(SELECT DISTINCT w FROM former f JOIN changed c ON c.id = f.id,
      LATERAL pg_catalog.unnest(ARRAY[f.workspace_id, c.workspace_id]) w
    WHERE w IS NOT NULL
      AND pg_catalog.to_jsonb(f) - ARRAY['clis', 'tools', 'protocol_version', 'last_seen_at', 'disk', 'drain']
        IS DISTINCT FROM pg_catalog.to_jsonb(c) - ARRAY['clis', 'tools', 'protocol_version', 'last_seen_at', 'disk', 'drain']), TG_TABLE_NAME);
  RETURN NULL;
END $$;--> statement-breakpoint
DROP TRIGGER dispand_held_update ON "runners";--> statement-breakpoint
CREATE TRIGGER dispand_held_update AFTER UPDATE ON "runners" REFERENCING OLD TABLE AS former NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_runner();

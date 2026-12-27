CREATE SEQUENCE "public"."rows_version_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "row_version" bigint;--> statement-breakpoint
ALTER TABLE "rows" ADD COLUMN "version" bigint DEFAULT nextval('rows_version_seq') NOT NULL;--> statement-breakpoint
-- A row's next version, as its values change: given in the update, so under the row's lock, and so above any version a
-- write of the same row that committed first gave it. A write that changes no value keeps its version.
CREATE FUNCTION dispand_rows_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."values" IS DISTINCT FROM OLD."values" THEN
    NEW."version" := nextval('rows_version_seq');
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER rows_version BEFORE UPDATE ON "rows" FOR EACH ROW EXECUTE FUNCTION dispand_rows_version();--> statement-breakpoint
-- The version a change made: its row as its transaction wrote it, the change being recorded after the write. A deleted
-- row's change has none.
CREATE FUNCTION dispand_events_row_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."row_version" := (SELECT r."version" FROM "rows" r WHERE r."id" = NEW."row_id");
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER events_row_version BEFORE INSERT ON "events" FOR EACH ROW EXECUTE FUNCTION dispand_events_row_version();

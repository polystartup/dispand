ALTER TABLE "waits" DROP CONSTRAINT "waits_kind_check";--> statement-breakpoint
-- Added, then given their defaults, in two statements: a volatile default in ADD COLUMN would rewrite the whole table under
-- its exclusive lock. Rows already there keep none: unknown, never counted by it (`aboveFloor`, `engine/source-waits.ts`).
ALTER TABLE "events" ADD COLUMN "xid" "xid8";--> statement-breakpoint
ALTER TABLE "events" ALTER COLUMN "xid" SET DEFAULT pg_current_xact_id();--> statement-breakpoint
ALTER TABLE "poll_items" ADD COLUMN "version" bigint;--> statement-breakpoint
ALTER TABLE "poll_items" ALTER COLUMN "version" SET DEFAULT nextval('rows_version_seq');--> statement-breakpoint
ALTER TABLE "poll_items" ADD COLUMN "xid" "xid8";--> statement-breakpoint
ALTER TABLE "poll_items" ALTER COLUMN "xid" SET DEFAULT pg_current_xact_id();--> statement-breakpoint
ALTER TABLE "waits" ADD COLUMN "table_id" text;--> statement-breakpoint
ALTER TABLE "waits" ADD COLUMN "row_id" text;--> statement-breakpoint
ALTER TABLE "waits" ADD COLUMN "trigger_id" text;--> statement-breakpoint
ALTER TABLE "waits" ADD COLUMN "operation" text;--> statement-breakpoint
ALTER TABLE "waits" ADD COLUMN "filters" jsonb;--> statement-breakpoint
ALTER TABLE "waits" ADD COLUMN "snapshot" text;--> statement-breakpoint
ALTER TABLE "waits" ADD COLUMN "system_id" text;--> statement-breakpoint
ALTER TABLE "waits" ADD COLUMN "delivered" text[];--> statement-breakpoint
CREATE INDEX "waits_table_idx" ON "waits" USING btree ("table_id") WHERE "waits"."state" = 'waiting';--> statement-breakpoint
CREATE INDEX "waits_trigger_idx" ON "waits" USING btree ("trigger_id") WHERE "waits"."state" = 'waiting';--> statement-breakpoint
ALTER TABLE "waits" ADD CONSTRAINT "waits_operation_check" CHECK ("waits"."operation" in ('created', 'updated'));--> statement-breakpoint
ALTER TABLE "waits" ADD CONSTRAINT "waits_kind_check" CHECK ("waits"."kind" in ('time', 'linked', 'event', 'row'));
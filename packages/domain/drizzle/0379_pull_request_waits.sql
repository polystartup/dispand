ALTER TABLE "waits" DROP CONSTRAINT "waits_kind_check";--> statement-breakpoint
ALTER TABLE "waits" ADD COLUMN "repository" text;--> statement-breakpoint
ALTER TABLE "waits" ADD COLUMN "pull_request" integer;--> statement-breakpoint
ALTER TABLE "waits" ADD COLUMN "until" text;--> statement-breakpoint
ALTER TABLE "waits" ADD COLUMN "seen" jsonb;--> statement-breakpoint
ALTER TABLE "waits" ADD COLUMN "look_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "waits_look_idx" ON "waits" USING btree ("look_at") WHERE "waits"."state" = 'waiting' and "waits"."kind" = 'pull_request';--> statement-breakpoint
ALTER TABLE "waits" ADD CONSTRAINT "waits_until_check" CHECK ("waits"."until" in ('checks', 'review', 'merged'));--> statement-breakpoint
ALTER TABLE "waits" ADD CONSTRAINT "waits_kind_check" CHECK ("waits"."kind" in ('time', 'linked', 'event', 'row', 'pull_request'));
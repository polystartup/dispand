ALTER TABLE "proposals" ADD COLUMN "outcome" text;--> statement-breakpoint
ALTER TABLE "proposals" ADD COLUMN "difference" text;--> statement-breakpoint
ALTER TABLE "proposals" ADD COLUMN "groups" jsonb;
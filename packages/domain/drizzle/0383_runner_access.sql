ALTER TABLE "harnesses" ADD COLUMN "access" text DEFAULT 'workspace' NOT NULL;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "access" text DEFAULT 'workspace' NOT NULL;--> statement-breakpoint
ALTER TABLE "harnesses" ADD CONSTRAINT "harnesses_access_check" CHECK ("harnesses"."access" in ('private', 'workspace'));--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_access_check" CHECK ("runners"."access" in ('private', 'workspace'));

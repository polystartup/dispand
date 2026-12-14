ALTER TABLE "plugins" ADD COLUMN "community" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "plugins" SET "community" = true WHERE "id" IN (SELECT "plugin_id" FROM "skill_packages" WHERE "community");

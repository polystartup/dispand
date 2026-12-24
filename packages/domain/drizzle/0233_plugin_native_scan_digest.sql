ALTER TABLE "plugins" ADD COLUMN "native_scan_digest" text;--> statement-breakpoint
-- A pin at the installed commit came from the read whose digest the plugin kept: the same digest. Others can't be verified and stay null.
UPDATE "plugins" SET "native_scan_digest" = "content_digest" WHERE "native_digest" IS NOT NULL AND "native_sha" = "sha" AND "content_digest" IS NOT NULL;
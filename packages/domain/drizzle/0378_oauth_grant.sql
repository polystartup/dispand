ALTER TABLE "tool_sign_ins" ADD COLUMN "oauth_grant" text DEFAULT 'none';--> statement-breakpoint
ALTER TABLE "tools" ADD COLUMN "oauth_grant" text DEFAULT 'none';--> statement-breakpoint
CREATE INDEX "tool_sign_ins_oauth_grant_idx" ON "tool_sign_ins" USING btree ("oauth_grant");--> statement-breakpoint
CREATE INDEX "tools_oauth_grant_idx" ON "tools" USING btree ("oauth_grant");--> statement-breakpoint
-- A sign-in sealed before this may hold tokens of any grant: not read yet (null) until the start-up pass reads it (`markOAuthGrants`).
UPDATE "tool_sign_ins" SET "oauth_grant" = NULL WHERE "oauth_sealed" IS NOT NULL;--> statement-breakpoint
UPDATE "tools" SET "oauth_grant" = NULL WHERE "oauth_sealed" IS NOT NULL;

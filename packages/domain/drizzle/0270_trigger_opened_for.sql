ALTER TABLE "tool_sign_ins" ALTER COLUMN "oauth_sealed" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "triggers" ADD COLUMN "private_opened_for" jsonb DEFAULT '[]'::jsonb NOT NULL;
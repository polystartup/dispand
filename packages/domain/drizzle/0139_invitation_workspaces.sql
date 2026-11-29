ALTER TABLE "workspace_invitations" DROP CONSTRAINT "workspace_invitations_token_hash_unique";--> statement-breakpoint
ALTER TABLE "workspace_invitations" ADD COLUMN "invited" jsonb;--> statement-breakpoint
ALTER TABLE "workspace_invitations" ADD CONSTRAINT "workspace_invitations_token_hash_workspace_id_unique" UNIQUE("token_hash","workspace_id");
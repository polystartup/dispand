ALTER TABLE "triggers" ADD COLUMN "webhook_signature" text;--> statement-breakpoint
ALTER TABLE "triggers" ADD COLUMN "webhook_signing_secret_sealed" text;--> statement-breakpoint
ALTER TABLE "triggers" ADD CONSTRAINT "triggers_webhook_signature_check" CHECK ("triggers"."webhook_signature" in ('github', 'stripe', 'hmac'));
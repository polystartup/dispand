ALTER TABLE "agents" ADD COLUMN "keeps_own_settings" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "steered_by_consult" boolean DEFAULT false NOT NULL;
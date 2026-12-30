ALTER TABLE "agents" DROP CONSTRAINT "agents_access_check";--> statement-breakpoint
ALTER TABLE "triggers" DROP CONSTRAINT "triggers_access_check";--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_access_check" CHECK ("agents"."access" in ('private', 'workspace', 'custom'));--> statement-breakpoint
ALTER TABLE "triggers" ADD CONSTRAINT "triggers_access_check" CHECK ("triggers"."access" in ('private', 'workspace', 'custom'));
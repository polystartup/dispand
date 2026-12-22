ALTER TABLE "spending_calls" ADD COLUMN "user_id" text;--> statement-breakpoint
ALTER TABLE "spending_calls" ADD COLUMN "enrollment_id" text;--> statement-breakpoint
ALTER TABLE "spending_calls" ADD COLUMN "value_micros" bigint;--> statement-breakpoint
ALTER TABLE "spending_calls" ADD COLUMN "provider" text;--> statement-breakpoint
ALTER TABLE "spending_calls" ADD CONSTRAINT "spending_calls_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spending_calls" ADD CONSTRAINT "spending_calls_personal_attribution" CHECK (("spending_calls"."enrollment_id" is null) or "spending_calls"."personal");--> statement-breakpoint
-- An older call keeps what was recorded then: its amount is its value unless it was on a person's own
-- subscription, which recorded none, and whose person stays unknown. Its provider is its step's harness's as the
-- step kept it (a harness's kind can change since), while the step exists and still names that harness; otherwise unknown.
UPDATE "spending_calls" SET "value_micros" = "cost_micros" WHERE NOT "personal";--> statement-breakpoint
UPDATE "spending_calls" c SET "provider" = CASE s."harness"->>'kind' WHEN 'claude-code' THEN 'anthropic' WHEN 'codex' THEN 'openai' ELSE s."harness"->>'kind' END
FROM "step_runs" s WHERE s."id" = c."step_run_id" AND s."harness"->>'id' = c."harness_id";

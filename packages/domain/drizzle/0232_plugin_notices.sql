ALTER TABLE "questions" DROP CONSTRAINT "questions_run_or_spending";--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "plugin_id" text;--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_plugin_id_plugins_id_fk" FOREIGN KEY ("plugin_id") REFERENCES "public"."plugins"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "questions_plugin_idx" ON "questions" USING btree ("plugin_id") WHERE "questions"."plugin_id" is not null;--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_run_or_spending" CHECK (("questions"."run_id" is not null or "questions"."spending_id" is not null or "questions"."plugin_id" is not null) and ("questions"."kind" <> 'notice' or "questions"."run_id" is null));
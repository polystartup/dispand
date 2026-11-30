CREATE INDEX "artifacts_step_idx" ON "artifacts" USING btree ("step_run_id");--> statement-breakpoint
CREATE INDEX "artifacts_message_idx" ON "artifacts" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "cloud_sessions_step_idx" ON "cloud_sessions" USING btree ("step_run_id");--> statement-breakpoint
CREATE INDEX "event_fires_run_idx" ON "event_fires" USING btree ("run_id") WHERE "event_fires"."run_id" is not null;--> statement-breakpoint
CREATE INDEX "events_root_pending_idx" ON "events" USING btree ("root_id") WHERE "events"."processed_at" is null;--> statement-breakpoint
CREATE INDEX "events_writer_idx" ON "events" USING btree (("actor"->>'runId')) WHERE "events"."processed_at" is null;--> statement-breakpoint
CREATE INDEX "poll_items_run_idx" ON "poll_items" USING btree ("run_id") WHERE "poll_items"."run_id" is not null;--> statement-breakpoint
CREATE INDEX "questions_step_idx" ON "questions" USING btree ("step_run_id") WHERE "questions"."step_run_id" is not null;--> statement-breakpoint
CREATE INDEX "roots_run_idx" ON "roots" USING btree ("run_id") WHERE "roots"."run_id" is not null;--> statement-breakpoint
CREATE INDEX "runs_finished_idx" ON "runs" USING btree ("finished_at") WHERE "runs"."finished_at" is not null;--> statement-breakpoint
CREATE INDEX "schedule_fires_run_idx" ON "schedule_fires" USING btree ("run_id") WHERE "schedule_fires"."run_id" is not null;--> statement-breakpoint
CREATE INDEX "trigger_fires_run_idx" ON "trigger_fires" USING btree ("run_id") WHERE "trigger_fires"."run_id" is not null;
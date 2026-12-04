CREATE TABLE "model_prices" (
	"harness_id" text NOT NULL,
	"model" text NOT NULL,
	"free" boolean DEFAULT false NOT NULL,
	"input_micros" bigint,
	"output_micros" bigint,
	"cache_read_micros" bigint,
	"cache_write_micros" bigint,
	"set_by" text,
	CONSTRAINT "model_prices_harness_id_model_pk" PRIMARY KEY("harness_id","model"),
	CONSTRAINT "model_prices_rates" CHECK ("model_prices"."free" or coalesce("model_prices"."input_micros" >= 0 and "model_prices"."output_micros" >= 0 and "model_prices"."cache_read_micros" >= 0 and "model_prices"."cache_write_micros" >= 0, false))
);
--> statement-breakpoint
CREATE TABLE "spending_calls" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"run_id" text NOT NULL,
	"step_run_id" text NOT NULL,
	"harness_id" text,
	"model" text NOT NULL,
	"agent_id" text,
	"agent_name" text,
	"trigger_id" text,
	"trigger_name" text,
	"person_id" text,
	"input_tokens" bigint NOT NULL,
	"cache_read_tokens" bigint NOT NULL,
	"cache_write_tokens" bigint NOT NULL,
	"cache_write_1h_tokens" bigint NOT NULL,
	"output_tokens" bigint NOT NULL,
	"cost_micros" bigint NOT NULL,
	"price_not_set" boolean DEFAULT false NOT NULL,
	"estimated" boolean DEFAULT false NOT NULL,
	"plan_login" boolean DEFAULT false NOT NULL,
	"personal" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "model_prices" ADD CONSTRAINT "model_prices_harness_id_harnesses_id_fk" FOREIGN KEY ("harness_id") REFERENCES "public"."harnesses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_prices" ADD CONSTRAINT "model_prices_set_by_user_id_fk" FOREIGN KEY ("set_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spending_calls" ADD CONSTRAINT "spending_calls_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spending_calls" ADD CONSTRAINT "spending_calls_person_id_user_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "spending_calls_workspace_at_idx" ON "spending_calls" USING btree ("workspace_id","at");--> statement-breakpoint
CREATE INDEX "spending_calls_run_idx" ON "spending_calls" USING btree ("run_id");
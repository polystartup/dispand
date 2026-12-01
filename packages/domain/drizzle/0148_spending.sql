CREATE TABLE "spending" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"scope" text NOT NULL,
	"agent_id" text,
	"trigger_id" text,
	"person_id" text,
	"run_id" text,
	"period_start" timestamp with time zone,
	"period_end" timestamp with time zone,
	"settled_micros" bigint DEFAULT 0 NOT NULL,
	"reserved_micros" bigint DEFAULT 0 NOT NULL,
	"reached_at" timestamp with time zone,
	"top_up_cents" bigint DEFAULT 0 NOT NULL,
	"topped_up_by" text,
	"muted" boolean DEFAULT false NOT NULL,
	CONSTRAINT "spending_period_key" UNIQUE NULLS NOT DISTINCT("workspace_id","scope","agent_id","trigger_id","person_id","run_id","period_start"),
	CONSTRAINT "spending_scope_check" CHECK ("spending"."scope" in ('workspace', 'agent', 'trigger', 'stem', 'jobLimit'))
);
--> statement-breakpoint
CREATE TABLE "spending_limits" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"kind" text NOT NULL,
	"scope" text NOT NULL,
	"agent_id" text,
	"trigger_id" text,
	"period" text,
	"amount_cents" bigint,
	"set_by" text,
	CONSTRAINT "spending_limits_subject_key" UNIQUE NULLS NOT DISTINCT("workspace_id","kind","scope","agent_id","trigger_id"),
	CONSTRAINT "spending_limits_shape" CHECK (("spending_limits"."kind" = 'budget') = ("spending_limits"."period" is not null) and ("spending_limits"."scope" = 'agent') = ("spending_limits"."agent_id" is not null) and ("spending_limits"."scope" = 'trigger') = ("spending_limits"."trigger_id" is not null) and "spending_limits"."amount_cents" >= 0 and not ("spending_limits"."scope" = 'workspace' and "spending_limits"."period" = 'day')),
	CONSTRAINT "spending_limits_kind_check" CHECK ("spending_limits"."kind" in ('budget', 'jobLimit')),
	CONSTRAINT "spending_limits_scope_check" CHECK ("spending_limits"."scope" in ('workspace', 'agent', 'trigger', 'stem')),
	CONSTRAINT "spending_limits_period_check" CHECK ("spending_limits"."period" in ('day', 'month'))
);
--> statement-breakpoint
ALTER TABLE "questions" DROP CONSTRAINT "questions_kind_check";--> statement-breakpoint
ALTER TABLE "questions" ALTER COLUMN "run_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "spending_id" text;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "budget_time_zone" text;--> statement-breakpoint
-- The workspaces that exist now count their budgets from now; one made later has none.
ALTER TABLE "workspaces" ADD COLUMN "budgets_since" timestamp with time zone DEFAULT now();--> statement-breakpoint
ALTER TABLE "workspaces" ALTER COLUMN "budgets_since" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "spending" ADD CONSTRAINT "spending_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spending" ADD CONSTRAINT "spending_person_id_user_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spending" ADD CONSTRAINT "spending_topped_up_by_user_id_fk" FOREIGN KEY ("topped_up_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spending_limits" ADD CONSTRAINT "spending_limits_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spending_limits" ADD CONSTRAINT "spending_limits_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spending_limits" ADD CONSTRAINT "spending_limits_set_by_user_id_fk" FOREIGN KEY ("set_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "spending_period_end_idx" ON "spending" USING btree ("period_end");--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_spending_id_spending_id_fk" FOREIGN KEY ("spending_id") REFERENCES "public"."spending"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "questions_spending_idx" ON "questions" USING btree ("spending_id") WHERE "questions"."spending_id" is not null;--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_run_or_spending" CHECK (("questions"."run_id" is not null or "questions"."spending_id" is not null) and ("questions"."kind" <> 'notice' or "questions"."run_id" is null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_kind_check" CHECK ("questions"."kind" in ('question', 'approval', 'consult', 'notice')) NOT VALID;
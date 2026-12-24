CREATE TABLE "subscription_plan_caps" (
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"harness" text NOT NULL,
	"identity" text NOT NULL,
	"caps" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subscription_plan_caps_workspace_id_user_id_harness_identity_pk" PRIMARY KEY("workspace_id","user_id","harness","identity"),
	CONSTRAINT "subscription_plan_caps_harness_check" CHECK ("subscription_plan_caps"."harness" in ('claude-code', 'codex'))
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "plan_override_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "subscription_plan_caps" ADD CONSTRAINT "subscription_plan_caps_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_plan_caps" ADD CONSTRAINT "subscription_plan_caps_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;
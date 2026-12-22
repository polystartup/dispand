CREATE TABLE "subscription_limits" (
	"enrollment_id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"limits" jsonb NOT NULL,
	"reported_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "subscription_limits" ADD CONSTRAINT "subscription_limits_enrollment_id_subscription_enrollments_id_fk" FOREIGN KEY ("enrollment_id") REFERENCES "public"."subscription_enrollments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_limits" ADD CONSTRAINT "subscription_limits_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_limits" ADD CONSTRAINT "subscription_limits_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;
CREATE TABLE "runner_pair_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"code_hash" text NOT NULL,
	"secret_hash" text NOT NULL,
	"machine" jsonb NOT NULL,
	"address" text,
	"expires_at" timestamp with time zone NOT NULL,
	"workspace_id" text,
	"runner_id" text,
	"approved_by" text,
	"enroll" boolean DEFAULT false NOT NULL,
	"refused_at" timestamp with time zone,
	"collected_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runner_pair_requests_code_hash_unique" UNIQUE("code_hash"),
	CONSTRAINT "runner_pair_requests_secret_hash_unique" UNIQUE("secret_hash")
);
--> statement-breakpoint
ALTER TABLE "runner_pair_requests" ADD CONSTRAINT "runner_pair_requests_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_pair_requests" ADD CONSTRAINT "runner_pair_requests_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_pair_requests" ADD CONSTRAINT "runner_pair_requests_approved_by_user_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;
CREATE TABLE "tool_sign_in_agents" (
	"sign_in_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"revision" integer NOT NULL,
	CONSTRAINT "tool_sign_in_agents_sign_in_id_agent_id_pk" PRIMARY KEY("sign_in_id","agent_id")
);
--> statement-breakpoint
CREATE TABLE "tool_sign_ins" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"tool_id" text NOT NULL,
	"user_id" text NOT NULL,
	"oauth_sealed" text NOT NULL,
	"oauth_status" text NOT NULL,
	"oauth_state_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tool_sign_ins_oauth_status_check" CHECK ("tool_sign_ins"."oauth_status" in ('authorize', 'connected', 'reauthorize'))
);
--> statement-breakpoint
ALTER TABLE "tools" ADD COLUMN "sign_in_mode" text DEFAULT 'shared' NOT NULL;--> statement-breakpoint
ALTER TABLE "tools" ADD COLUMN "connected_by" text;--> statement-breakpoint
ALTER TABLE "tool_sign_in_agents" ADD CONSTRAINT "tool_sign_in_agents_sign_in_id_tool_sign_ins_id_fk" FOREIGN KEY ("sign_in_id") REFERENCES "public"."tool_sign_ins"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_sign_in_agents" ADD CONSTRAINT "tool_sign_in_agents_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_sign_ins" ADD CONSTRAINT "tool_sign_ins_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_sign_ins" ADD CONSTRAINT "tool_sign_ins_tool_id_tools_id_fk" FOREIGN KEY ("tool_id") REFERENCES "public"."tools"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_sign_ins" ADD CONSTRAINT "tool_sign_ins_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tool_sign_ins_tool_user_idx" ON "tool_sign_ins" USING btree ("tool_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tool_sign_ins_oauth_state_idx" ON "tool_sign_ins" USING btree ("oauth_state_hash") WHERE "tool_sign_ins"."oauth_state_hash" is not null;--> statement-breakpoint
ALTER TABLE "tools" ADD CONSTRAINT "tools_connected_by_user_id_fk" FOREIGN KEY ("connected_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tools_private_idx" ON "tools" USING btree ("workspace_id",coalesce("catalog_id", md5("url")),"transport") WHERE "tools"."sign_in_mode" = 'private';--> statement-breakpoint
ALTER TABLE "tools" ADD CONSTRAINT "tools_sign_in_mode_check" CHECK ("tools"."sign_in_mode" in ('shared', 'private'));
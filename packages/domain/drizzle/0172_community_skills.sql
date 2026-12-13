CREATE TABLE "directory_skills" (
	"workspace_id" text NOT NULL,
	"skill_id" text NOT NULL,
	"repository_url" text NOT NULL,
	"name" text NOT NULL,
	"page" text NOT NULL,
	"installs" integer NOT NULL,
	"audits" jsonb NOT NULL,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "directory_skills_workspace_id_skill_id_pk" PRIMARY KEY("workspace_id","skill_id")
);
--> statement-breakpoint
ALTER TABLE "skill_packages" ADD COLUMN "community" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "directory_skills" ADD CONSTRAINT "directory_skills_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "directory_skills_repository_idx" ON "directory_skills" USING btree ("workspace_id","repository_url");
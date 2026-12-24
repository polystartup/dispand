CREATE TABLE "attachment_texts" (
	"attachment_id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"text" text NOT NULL,
	"vector_en" "tsvector" NOT NULL,
	"vector_fr" "tsvector" NOT NULL,
	"state" text NOT NULL,
	"extracted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attachment_texts_state_check" CHECK ("attachment_texts"."state" in ('ok', 'cut', 'none', 'unreadable', 'too-large'))
);
--> statement-breakpoint
ALTER TABLE "attachment_texts" ADD CONSTRAINT "attachment_texts_attachment_id_attachments_id_fk" FOREIGN KEY ("attachment_id") REFERENCES "public"."attachments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attachment_texts" ADD CONSTRAINT "attachment_texts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attachment_texts_workspace_idx" ON "attachment_texts" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "attachment_texts_en_idx" ON "attachment_texts" USING gin ("vector_en");--> statement-breakpoint
CREATE INDEX "attachment_texts_fr_idx" ON "attachment_texts" USING gin ("vector_fr");